import asyncio

from pycrdt import Doc, Map

from jupytergis_core import fold, handler


def test_failed_fold_keeps_edits_and_retry_keeps_newer_edits(monkeypatch):
    original = {"id": "saved", "geometry": {"type": "Point", "coordinates": [1, 2]}}
    updated = {"id": "updated", "geometry": {"type": "Point", "coordinates": [2, 3]}}
    newer = {**updated, "geometry": {"type": "Point", "coordinates": [3, 4]}}
    doc = Doc()
    stores = Map({
        "example": Map({
            "features": Map({"saved": original, "updated": updated}),
            "meta": {"foldRequested": True},
        })
    })
    sources = Map({
        "source": {
            "type": "FeatureStoreSource",
            "parameters": {"storeId": "example", "baselineVersion": 1},
        }
    })
    doc["featureStores"] = stores
    doc["sources"] = sources
    service = fold.FeatureStoreFold(doc, stores, sources)
    jobs = []

    def schedule(callback, *args):
        if callback == service._run_fold:
            jobs.append((callback, args))
        return True

    def fail(*_args):
        raise RuntimeError("database unavailable")

    async def refresh():
        return True

    monkeypatch.setattr(service, "_schedule", schedule)
    monkeypatch.setattr(fold, "get_postgis_url", lambda: "test")
    monkeypatch.setattr(fold, "ensure_feature_store_table", lambda *_args: None)
    monkeypatch.setattr(fold, "merge_overlay_features_via_psql", fail)
    monkeypatch.setattr(handler, "refresh_tipg_catalog", refresh)

    store = stores["example"]
    features = store["features"]
    service._maybe_begin_fold("example")
    assert features.to_py() == {"saved": original, "updated": updated}
    callback, args = jobs.pop()
    asyncio.run(callback(*args))
    assert features.to_py() == {"saved": original, "updated": updated}
    assert store["meta"]["compacting"] is False
    assert sources["source"]["parameters"]["baselineVersion"] == 1

    writes = []
    monkeypatch.setattr(
        fold, "merge_overlay_features_via_psql", lambda _url, _id, rows: writes.extend(rows)
    )
    fold._write_meta(store, foldRequested=True)
    service._maybe_begin_fold("example")
    features["updated"] = newer
    callback, args = jobs.pop()
    asyncio.run(callback(*args))
    assert {row["id"]: row for row in writes} == {"saved": original, "updated": updated}
    assert features.to_py() == {"updated": newer}
    assert store["meta"]["compacting"] is False
    assert sources["source"]["parameters"]["baselineVersion"] == 2
