import { expect, test } from 'bun:test';
import { placeMasonry } from '../web/src/lib/masonry.js';

test('cards of one shape form plain rows', () => {
  expect(placeMasonry([100, 100, 100, 100, 100], 3, 10)).toEqual({
    places: [
      { column: 0, top: 0 },
      { column: 1, top: 0 },
      { column: 2, top: 0 },
      { column: 0, top: 110 },
      { column: 1, top: 110 },
    ],
    height: 210,
  });
});

test('a card goes to the shortest column', () => {
  const { places, height } = placeMasonry([300, 50, 100, 80], 3, 10);
  expect(places[3]).toEqual({ column: 1, top: 60 });
  expect(height).toBe(300);
  expect(placeMasonry([300, 50, 100, 80, 20], 3, 10).places[4]).toEqual({ column: 2, top: 110 });
});

test('cards never overlap, and stay where they are when more are added', () => {
  const heights = Array.from({ length: 200 }, (_, i) => 60 + ((i * 7919) % 400));
  const all = placeMasonry(heights, 5, 8);
  expect(placeMasonry(heights.slice(0, 60), 5, 8).places).toEqual(all.places.slice(0, 60));
  for (let column = 0; column < 5; column++) {
    let end = -8;
    all.places.forEach((place, i) => {
      if (place.column !== column) return;
      expect(place.top).toBe(end + 8);
      end = place.top + heights[i];
    });
    expect(end).toBeLessThanOrEqual(all.height);
  }
});

test('no cards take no space', () => {
  expect(placeMasonry([], 4, 10)).toEqual({ places: [], height: 0 });
});
