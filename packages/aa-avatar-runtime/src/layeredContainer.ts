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

  /** Reuses stable topology, rebuilding when a single part changes its mesh. */
  update(parts: DeformedPart[], textures: ReadonlyMap<string, Texture>): void {
    if (parts.length !== this.layers.length) {
      this.rebuild(parts, textures);
      return;
    }
    // Face expressions and held-item poses swap one part's mesh without
    // changing the layer count. Writing a differently sized vertex buffer into
    // the previous geometry would overflow it (RangeError) or leave UVs behind,
    // so treat any length change as a topology change and rebuild.
    const topologyChanged = parts.some((deformed, index) => {
      const geometry = this.layers[index].mesh.geometry;
      return deformed.positions.length !== geometry.getBuffer('aPosition').data.length ||
        deformed.uvs.length !== geometry.getBuffer('aUV').data.length ||
        deformed.indices.length !== (geometry.indexBuffer?.data.length ?? 0);
    });
    if (topologyChanged) {
      this.rebuild(parts, textures);
      return;
    }
    parts.forEach((deformed, index) => {
      const layer = this.layers[index];
      const positionBuffer = layer.mesh.geometry.getBuffer('aPosition');
      positionBuffer.data.set(deformed.positions);
      positionBuffer.update();
      const uvBuffer = layer.mesh.geometry.getBuffer('aUV');
      uvBuffer.data.set(deformed.uvs);
      uvBuffer.update();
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
