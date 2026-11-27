import assert from 'node:assert/strict';
import { test } from 'node:test';
import { avatarPalette, dyeAvatarPixels, dyedTextureKey } from '../src/coloring';
import type { AvatarPalette } from '../src/types';
import { asset, makeDataset } from './fixtures';

function imageData(pixels: number[], width = pixels.length / 4, height = 1): ImageData {
  return { data: new Uint8ClampedArray(pixels), width, height, colorSpace: 'srgb' };
}

const palette: AvatarPalette = {
  primary: '#ff0000',
  secondary: '#00ff00',
  tertiary: '#0000ff',
  quaternary: '#00ffff',
  quinary: '#ff00ff',
  skin: '#ffff00',
  base: '#ffffff',
};

test('empty default-look overrides preserve factory primary and secondary ColorSet colors', () => {
  const dataset = makeDataset();
  dataset.colorSets = {
    'Top|Shirt_Plain': { p: '#fedf27', s: '#3858a7', t: 0 },
    'Bottom|Shorts_Baggy': { p: '#fedf27', s: '#3858a7', t: 0 },
  };
  const look = { direction: 'F' as const, slots: { Top: 'Shirt_Plain', Bottom: 'Shorts_Baggy' }, colors: {} };
  assert.deepEqual(avatarPalette(dataset, look, 'Top', 'Shirt_Plain'), {
    primary: '#fedf27', secondary: '#3858a7', tertiary: '#ffffff',
    quaternary: '#ffffff', quinary: '#feec7d', skin: '#ebd0bd', base: '#ffffff',
  });
  assert.equal(avatarPalette(dataset, look, 'Leg', 'TShirt_Secondary').primary, '#fedf27');
});

test('linked back layers use the selected primary slot style and explicit primary overrides', () => {
  const dataset = makeDataset();
  dataset.colorSets = {
    'Hair|Selected': { p: '#123456', s: '#abcdef', t: 0 },
    'Hair|Other': { p: '#999999', s: '#888888', t: 0 },
    'Bottom|Selected': { p: '#654321', s: '#abcdef', t: 0 },
  };
  const look = { direction: 'F' as const, slots: { Hair: 'Selected', Bottom: 'Selected' }, colors: {} };
  assert.equal(avatarPalette(dataset, look, 'HairBack', 'Other').primary, '#123456');
  assert.equal(avatarPalette(dataset, look, 'BottomBack', 'Other').primary, '#654321');
  assert.equal(avatarPalette(dataset, { ...look, colors: { Hair: '#112233' } }, 'HairBack', 'Other').primary, '#112233');
});

test('dyed texture identity includes secondary colors and mask pixel identity', () => {
  const image = asset('Top|Shirt_Plain|F');
  const mask = asset('mask');
  const first = dyedTextureKey(image, mask, 'Top', 'Shirt_Plain', palette);
  const changed = dyedTextureKey(image, mask, 'Top', 'Shirt_Plain', { ...palette, secondary: '#010203' });
  const changedMask = dyedTextureKey({ ...image, pixelDigest: 'different-pixels' }, mask, 'Top', 'Shirt_Plain', palette);
  assert.notEqual(first, changed);
  assert.notEqual(first, changedMask);
});

test('CMT dye maps all seven mask channels without premultiplying alpha', () => {
  const albedo = imageData([
    255, 255, 255, 128, // red / primary
    255, 255, 255, 128, // green / secondary
    255, 255, 255, 128, // blue / tertiary
    255, 255, 255, 128, // cyan / quaternary
    255, 255, 255, 128, // magenta / quinary
    255, 255, 255, 128, // yellow / skin
    255, 255, 255, 128, // white / base
    200, 100, 50, 128,  // saturated albedo is preserved
    12, 34, 56, 0,      // transparent RGB is untouched
  ]);
  const mask = imageData([
    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255,
    0, 255, 255, 255, 255, 0, 255, 255, 255, 255, 0, 255,
    255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
  ]);
  dyeAvatarPixels(albedo, mask, palette);
  assert.deepEqual(Array.from(albedo.data), [
    255, 0, 0, 128, 0, 255, 0, 128, 0, 0, 255, 128,
    0, 255, 255, 128, 255, 0, 255, 128, 255, 255, 0, 128,
    255, 255, 255, 128, 200, 100, 50, 128, 12, 34, 56, 0,
  ]);
});

test('unmasked dye multiplies grayscale and preserves saturated pixels', () => {
  const albedo = imageData([128, 128, 128, 128, 200, 100, 50, 128]);
  dyeAvatarPixels(albedo, undefined, palette);
  assert.deepEqual(Array.from(albedo.data), [128, 0, 0, 128, 200, 100, 50, 128]);
});
