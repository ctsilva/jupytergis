import type { IDict } from '@jupytergis/schema';

export interface IDrawFeatureAttributes {
  featureId: string;
  attributes: IDict<any>;
}

export interface IDrawToolAdapter {
  readonly currentDrawLayerId: string | undefined;
  readonly currentDrawSourceId: string | undefined;
  handleGeometryTypeChange(drawGeometryLabel: string): void;
  enterLayer(): void;
  leaveDrawMode(): void;
  deleteAtCoordinate(coordinate: number[]): boolean;
  deleteSelectedFeatures(): boolean;
  toggleDeleteMode(): void;
  getFeatureAtCoordinate(
    coordinate: number[],
  ): IDrawFeatureAttributes | undefined;
  updateFeatureAttributes(featureId: string, attributes: IDict<any>): boolean;
  hasFeatureAtCoordinate(coordinate: number[]): boolean;
  setDrawLayerId(layerId: string): void;
  handleViewProjectionChanged(): void;
}

const noop = () => {
  // Shared by adapters with the drawing capability disabled.
};

export const NOOP_DRAW_TOOL: IDrawToolAdapter = {
  get currentDrawLayerId() {
    return undefined;
  },

  get currentDrawSourceId() {
    return undefined;
  },

  handleGeometryTypeChange: noop,
  enterLayer: noop,
  leaveDrawMode: noop,
  deleteAtCoordinate: () => false,
  deleteSelectedFeatures: () => false,
  toggleDeleteMode: noop,
  getFeatureAtCoordinate: () => undefined,
  updateFeatureAttributes: () => false,
  hasFeatureAtCoordinate: () => false,
  setDrawLayerId: noop,
  handleViewProjectionChanged: noop,
};
