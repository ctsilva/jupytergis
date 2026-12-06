import { IJupyterGISModel, IMapAdapterType } from '@jupytergis/schema';
import { Dialog, ReactWidget, showDialog } from '@jupyterlab/apputils';
import * as React from 'react';

import { DEFAULT_MAP_ADAPTER } from '@/src/mainview/mapAdapter';
import {
  getLayersUnsupportedBy,
  getSupportTable,
} from '@/src/mainview/mapAdapterFeatures';
import {
  convertRendererZoom,
  mapAdapterRegistry,
} from '@/src/mainview/mapAdapterRegistry';

interface IMapRendererProps {
  model: IJupyterGISModel;
  current: IMapAdapterType;
  selected: IMapAdapterType;
  onSelect: (type: IMapAdapterType) => void;
  capabilitiesRevision: number;
}

function MapRendererDialog(props: IMapRendererProps): JSX.Element {
  const { model, current, selected, onSelect, capabilitiesRevision } = props;
  const renderers = React.useMemo(
    () => [...mapAdapterRegistry.entries()],
    [capabilitiesRevision],
  );
  const selectedFeatures = mapAdapterRegistry.get(selected)?.features;
  const table = React.useMemo(
    () =>
      getSupportTable(
        renderers.map(([id, registration]) => [id, registration.features]),
      ),
    [renderers],
  );
  const skipped = React.useMemo(
    () => getLayersUnsupportedBy(model, selectedFeatures),
    [model, selectedFeatures],
  );

  return (
    <div
      style={{
        width: 'min(680px, 80vw)',
        maxHeight: '60vh',
        overflowY: 'auto',
      }}
    >
      <div
        role="radiogroup"
        aria-label="Map renderer"
        style={{ marginBottom: 12 }}
      >
        {!mapAdapterRegistry.get(current) && <p>{current} (unavailable)</p>}
        {renderers.map(([type, { features }]) => (
          <label
            key={type}
            style={{ display: 'block', margin: '4px 0' }}
          >
            <input
              type="radio"
              name="jgis-map-renderer"
              checked={selected === type}
              onChange={() => onSelect(type)}
            />{' '}
            {features.name}
            {type === current ? ' (current)' : ''}
          </label>
        ))}
      </div>

      {selected !== current && skipped.length > 0 && (
        <div style={{ color: 'var(--jp-warn-color1)' }}>
          Switching to {selectedFeatures?.name} will skip {skipped.length} layer
          {skipped.length > 1 ? 's' : ''}.
          <ul>
            {skipped.map((entry) => (
              <li key={entry.id}>
                {entry.name} — {entry.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={{ textAlign: 'left' }}>Feature</th>
            {renderers.map(([type, { features, experimental }]) => (
              <th key={type}>
                {features.name}
                {experimental ? ' (experimental)' : ''}
              </th>
            ))}
          </tr>
        </thead>
        {table.map((group) => (
          <tbody key={group.title}>
            <tr>
              <th
                colSpan={renderers.length + 1}
                style={{ textAlign: 'left', paddingTop: 24, paddingBottom: 8 }}
              >
                {group.title}
              </th>
            </tr>
            {group.rows.map((r) => (
              <tr key={r.label}>
                <td>{r.label}</td>
                {renderers.map(([type]) => {
                  const supported = r.support[type];

                  return (
                    <td
                      key={type}
                      style={{ textAlign: 'center' }}
                    >
                      <span
                        aria-label={supported ? 'Supported' : 'Not supported'}
                        title={supported ? 'Supported' : 'Not supported'}
                        style={{
                          fontSize: '1.4rem',
                          fontWeight: 700,
                          color: supported
                            ? 'var(--jp-success-color1)'
                            : 'var(--jp-error-color1)',
                          lineHeight: 1,
                        }}
                      >
                        {supported ? '🗸' : '🗶'}
                      </span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

class MapRendererBody
  extends ReactWidget
  implements Dialog.IBodyWidget<IMapAdapterType>
{
  private _model: IJupyterGISModel;
  private _current: IMapAdapterType;
  private _selected: IMapAdapterType;
  private _capabilitiesRevision = 0;

  constructor(model: IJupyterGISModel, current: IMapAdapterType) {
    super();
    this._model = model;
    this._current = current;
    this._selected = current;
  }

  getValue(): IMapAdapterType {
    return this._selected;
  }

  protected render(): JSX.Element {
    return (
      <MapRendererDialog
        model={this._model}
        current={this._current}
        selected={this._selected}
        capabilitiesRevision={this._capabilitiesRevision}
        onSelect={(type) => {
          this._selected = type;
          this.update();
          void mapAdapterRegistry
            .get(type)
            ?.prepareFeatures?.()
            .then(
              () => {
                if (this.isDisposed) return;
                this._capabilitiesRevision++;
                this.update();
              },
              () => undefined,
            );
        }}
      />
    );
  }
}

export async function showMapRendererDialog(
  model: IJupyterGISModel,
): Promise<void> {
  const current = model.getOptions().mapAdapter ?? DEFAULT_MAP_ADAPTER;
  const body = new MapRendererBody(model, current);
  const result = await showDialog({
    title: 'Select map renderer',
    body,
    buttons: [Dialog.cancelButton(), Dialog.okButton({ label: 'Apply' })],
  });

  if (!result.button.accept || !result.value || result.value === current) {
    return;
  }

  const options = model.getOptions();
  model.setOptions({
    ...options,
    mapAdapter: result.value,
    zoom: convertRendererZoom(options.zoom ?? 1, current, result.value),
    pitch:
      current === 'openlayers' || result.value === 'openlayers'
        ? 0
        : (options.pitch ?? 0),
  });
}
