"""Server-side fold of feature-store overlay into PostGIS"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import Callable

from pycrdt import Doc, Map

from .postgis import (
    drop_feature_store_table,
    ensure_feature_store_table,
    get_postgis_url,
    merge_overlay_features_via_psql,
    store_id_to_table_name,
)

logger = logging.getLogger(__name__)

TIPG_FEATURE_STORE_SCHEMA = "public"


def build_feature_store_tile_url_template(
    store_id: str,
    baseline_version: int = 0,
) -> str:
    """Relative MVT URL template for the Jupyter tipg proxy."""
    collection_id = f"{TIPG_FEATURE_STORE_SCHEMA}.{store_id_to_table_name(store_id)}"

    return (
        "jupytergis_core/tipg-featurestore-tiles/collections/"
        f"{collection_id}/tiles/WebMercatorQuad/{{z}}/{{x}}/{{y}}"
        f"?v={baseline_version}"
    )


def _plain_meta(store: Map) -> dict[str, Any]:
    meta = store.get("meta")
    if isinstance(meta, Map):
        return dict(meta.to_py() or {})

    if isinstance(meta, dict):
        return dict(meta)

    return {}


def _write_meta(store: Map, **updates: Any) -> None:
    meta = _plain_meta(store)
    meta.update(updates)
    store["meta"] = meta


def _snapshot_overlay(store: Map) -> dict[str, dict[str, Any]]:
    features = store.get("features")
    if isinstance(features, Map):
        plain = features.to_py() or {}
    elif isinstance(features, dict):
        plain = features
    else:
        return {}

    return {
        feature_id: dict(feature)
        for feature_id, feature in plain.items()
        if isinstance(feature, dict)
    }


def _remove_folded_features(store: Map, snapshot: dict[str, dict[str, Any]]) -> None:
    """Remove only the versions that were written to the baseline."""
    features = store.get("features")
    if isinstance(features, Map):
        for feature_id, feature in snapshot.items():
            if features.get(feature_id) == feature:
                del features[feature_id]


def bump_feature_store_sources(ysources: Map, store_id: str) -> None:
    """Bump baselineVersion / tileUrlTemplate on matching sources."""
    for source_id in list(ysources.keys()):
        source = ysources.get(source_id)
        if isinstance(source, Map):
            plain = source.to_py() or {}
        elif isinstance(source, dict):
            plain = dict(source)
        else:
            continue

        if plain.get("type") != "FeatureStoreSource":
            continue

        params = dict(plain.get("parameters") or {})
        if params.get("storeId") != store_id:
            continue

        next_version = int(params.get("baselineVersion") or 0) + 1
        params["baselineVersion"] = next_version
        params["tileUrlTemplate"] = build_feature_store_tile_url_template(
            store_id,
            next_version,
        )

        ysources[source_id] = {**plain, "parameters": params}


class FeatureStoreFold:
    """Observe featureStores and fold when a client sets foldRequested.

    Not wired through YJGIS.observe() — that callback would pollute
    the .jGIS file on every overlay point.
    """

    def __init__(
        self,
        ydoc: Doc,
        yfeature_stores: Map,
        ysources: Map,
    ) -> None:
        self._ydoc = ydoc
        self._yfeature_stores = yfeature_stores
        self._ysources = ysources
        self._in_flight: set[str] = set()
        self._pending_drop: set[str] = set()
        self._known_store_ids: set[str] = {
            store_id
            for store_id in list(yfeature_stores.keys())
            if isinstance(store_id, str)
        }
        self._subscription = yfeature_stores.observe_deep(self._on_change)

    def _on_change(self, _events: list[Any]) -> None:
        self._schedule(self._scan)

    def _schedule(self, callback: Callable[..., Any], *args: Any) -> bool:
        try:
            from tornado.ioloop import IOLoop

            IOLoop.current().add_callback(callback, *args)
            return True
        except Exception:
            logger.exception(
                "Could not schedule collaborative fold callback",
            )
            return False

    def _scan(self) -> None:
        current = {
            store_id
            for store_id in list(self._yfeature_stores.keys())
            if isinstance(store_id, str)
        }

        removed = self._known_store_ids - current
        self._known_store_ids = current

        for store_id in removed:
            self._queue_drop(store_id)

        for store_id in current:
            self._maybe_begin_fold(store_id)

    def _queue_drop(self, store_id: str) -> None:
        if store_id in self._in_flight:
            self._pending_drop.add(store_id)
            return

        postgis_url = get_postgis_url()
        if not postgis_url:
            logger.warning(
                "Feature store %s was removed but JGIS_POSTGIS_URL is unset",
                store_id,
            )
            return

        self._in_flight.add(store_id)
        if not self._schedule(self._run_drop, store_id, postgis_url):
            self._in_flight.discard(store_id)

    async def _run_drop(self, store_id: str, postgis_url: str) -> None:
        from tornado.ioloop import IOLoop

        from .handler import refresh_tipg_catalog

        try:
            table_name = store_id_to_table_name(store_id)
            await IOLoop.current().run_in_executor(
                None,
                drop_feature_store_table,
                postgis_url,
                table_name,
            )
            await refresh_tipg_catalog()
        except Exception:
            logger.exception(
                "Failed to drop feature store table for %s",
                store_id,
            )
        finally:
            self._in_flight.discard(store_id)
            self._pending_drop.discard(store_id)
            self._scan()

    def _maybe_begin_fold(self, store_id: str) -> None:
        if store_id in self._in_flight:
            return

        store = self._yfeature_stores.get(store_id)
        if not isinstance(store, Map):
            return

        meta = _plain_meta(store)
        if not meta.get("foldRequested"):
            return

        postgis_url = get_postgis_url()
        if not postgis_url:
            logger.warning(
                "Fold requested for store %s but JGIS_POSTGIS_URL is unset",
                store_id,
            )
            with self._ydoc.transaction():
                _write_meta(store, foldRequested=False)
            return

        self._in_flight.add(store_id)

        try:
            with self._ydoc.transaction():
                snapshot = _snapshot_overlay(store)
                _write_meta(store, compacting=True, foldRequested=False)
        except Exception:
            self._in_flight.discard(store_id)
            logger.exception(
                "Failed to snapshot overlay for store %s",
                store_id,
            )
            return

        if not self._schedule(self._run_fold, store_id, snapshot, postgis_url):
            self._in_flight.discard(store_id)
            with self._ydoc.transaction():
                _write_meta(store, compacting=False)

    async def _run_fold(
        self,
        store_id: str,
        snapshot: dict[str, dict[str, Any]],
        postgis_url: str,
    ) -> None:
        from tornado.ioloop import IOLoop

        from .handler import refresh_tipg_catalog

        wrote_baseline = False
        try:
            table_name = store_id_to_table_name(store_id)
            await IOLoop.current().run_in_executor(
                None,
                ensure_feature_store_table,
                postgis_url,
                table_name,
            )

            if snapshot:
                rows = [
                    {"id": feature_id, **feature}
                    for feature_id, feature in snapshot.items()
                ]
                await IOLoop.current().run_in_executor(
                    None,
                    merge_overlay_features_via_psql,
                    postgis_url,
                    store_id,
                    rows,
                )

            # Refresh before bump so clients hit a catalog that knows the table.
            await refresh_tipg_catalog()
            wrote_baseline = bool(snapshot)
        except Exception:
            logger.exception(
                "Collaborative overlay fold failed for store %s",
                store_id,
            )
        finally:
            store = self._yfeature_stores.get(store_id)
            if (
                isinstance(store, Map)
                and store_id not in self._pending_drop
                and _plain_meta(store).get("compacting")
            ):
                with self._ydoc.transaction():
                    if wrote_baseline:
                        bump_feature_store_sources(self._ysources, store_id)
                        _remove_folded_features(store, snapshot)
                    _write_meta(store, compacting=False)
            self._in_flight.discard(store_id)
            if store_id in self._pending_drop:
                self._pending_drop.discard(store_id)
                if store_id not in self._yfeature_stores:
                    self._queue_drop(store_id)
            else:
                self._scan()
