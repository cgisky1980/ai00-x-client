import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BufferImageSource, MeshSimple, Texture } from 'pixi.js';
import { LayeredContainer } from '../src/layeredContainer';
import { IDENTITY } from '../src/math';
import type { DeformedPart, PartPlan } from '../src/types';
import { asset } from './fixtures';

function texture(): Texture {
  return new Texture({
    source: new BufferImageSource({ resource: new Uint8Array([255, 255, 255, 255]), width: 1, height: 1 }),
  });
}

function part(key = 'pixel-layered'): PartPlan {
  return {
    node: 'Mesh', sort: 1, baseSort: 1, slot: null, style: '', key: 'layered',
    asset: asset('layered', key), verts: [], tris: [], rest: [IDENTITY], skin: [IDENTITY],
    flipX: false, flipY: false, rot: 0,
  };
}

function deformed(positions: number[], plan = part()): DeformedPart {
  return {
    part: plan,
    positions: new Float32Array(positions),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([0, 1, 2]),
    zIndex: 100,
    visible: true,
  };
}

test('Pixi8 position buffers update without replacing geometry or owning shared textures', () => {
  const image = texture();
  const container = new LayeredContainer();
  container.rebuild([deformed([0, 0, 1, 0, 0, 1])], new Map([['pixel-layered', image]]));
  const layer = container.layers[0];
  const buffer = layer.mesh.geometry.getBuffer('aPosition');
  const data = buffer.data;
  container.update([deformed([2, 3, 4, 5, 6, 7])], new Map([['pixel-layered', image]]));
  assert.equal(layer.mesh.geometry.getBuffer('aPosition'), buffer);
  assert.equal(buffer.data, data);
  assert.deepEqual(Array.from(layer.mesh.vertices), [2, 3, 4, 5, 6, 7]);
  assert.equal(layer.mesh.texture, image);
  container.destroy({ children: true });
  assert.equal(image.destroyed, false);
  image.destroy(true);
});

test('rebuild and destroy each destroy a mesh exactly once', () => {
  const image = texture();
  const container = new LayeredContainer();
  container.rebuild([deformed([0, 0, 1, 0, 0, 1])], new Map([['pixel-layered', image]]));
  const layer = container.layers[0];
  assert.ok(layer.mesh instanceof MeshSimple);
  const originalDestroy = layer.mesh.destroy.bind(layer.mesh);
  let destroyCalls = 0;
  layer.mesh.destroy = options => {
    destroyCalls++;
    originalDestroy(options);
  };
  container.rebuild([], new Map());
  assert.equal(destroyCalls, 1);
  assert.doesNotThrow(() => container.destroy({ children: true }));
  assert.doesNotThrow(() => container.destroy({ children: true }));
  assert.equal(destroyCalls, 1);
  assert.equal(image.destroyed, false);
  image.destroy(true);
});
