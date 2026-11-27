import { Container, MeshSimple, Texture } from 'pixi.js';
import type { DeformedPart } from './types';

export interface LayeredMesh {
  mesh: MeshSimple;
  assetKey: string;
}

/** Owns display objects and geometry only. TextureSource ownership remains with TextureCache. */
export class LayeredContainer extends Container {
  readonly layers: LayeredMesh[] = [];

  constructor(private readonly roundPixels = false) {
    super();
    this.sortableChildren = true;
  }

  rebuild(parts: DeformedPart[], textures: ReadonlyMap<string, Texture>): void {
    const created: LayeredMesh[] = [];
    try {
      parts.forEach((deformed, order) => {
        const assetKey = deformed.textureKey ?? deformed.part.asset?.pixelDigest ?? '';
        const texture = textures.get(assetKey) ?? Texture.EMPTY;
        const mesh = new MeshSimple({
          texture,
          vertices: deformed.positions,
          uvs: deformed.uvs,
          indices: deformed.indices,
        });
        mesh.tint = deformed.tint ?? 0xffffff;
        mesh.autoUpdate = false;
        mesh.roundPixels = this.roundPixels;
        mesh.visible = deformed.visible;
        mesh.zIndex = deformed.part.sort * 100 + order;
        mesh.label = deformed.part.node;
        created.push({ mesh, assetKey });
      });
    } catch (error) {
      for (const layer of created) {
        layer.mesh.destroy({ texture: false, textureSource: false });
      }
      throw error;
    }
    this.clear();
    for (const layer of created) {
      this.layers.push(layer);
      this.addChild(layer.mesh);
    }
    this.sortChildren();
  }

  /** Reuses stable topology; held items always remain quads. */
  update(parts: DeformedPart[], textures: ReadonlyMap<string, Texture>): void {
    if (parts.length !== this.layers.length) throw new Error('Avatar topology changed; rebuild required');
    parts.forEach((deformed, index) => {
      const layer = this.layers[index];
      const positionBuffer = layer.mesh.geometry.getBuffer('aPosition');
      positionBuffer.data.set(deformed.positions);
      positionBuffer.update();
      const assetKey = deformed.textureKey ?? deformed.part.asset?.pixelDigest ?? '';
      if (assetKey !== layer.assetKey) {
        layer.assetKey = assetKey;
        const texture = textures.get(assetKey) ?? Texture.EMPTY;
        layer.mesh.texture = texture;
      }
      layer.mesh.tint = deformed.tint ?? 0xffffff;
      layer.mesh.visible = deformed.visible;
      layer.mesh.zIndex = deformed.part.sort * 100 + index;
    });
    this.sortChildren();
  }

  private clear(): void {
    const layers = this.layers.splice(0);
    this.removeChildren();
    for (const layer of layers) {
      layer.mesh.destroy({ texture: false, textureSource: false });
    }
  }

  destroy(options?: { children?: boolean }): void {
    if (this.destroyed) return;
    // Remove owned meshes before Container destruction so children:true cannot destroy them twice.
    this.clear();
    super.destroy(options);
  }
}
