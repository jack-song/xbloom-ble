import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Recipe, RecipeError } from '../src/recipe.js';

const V = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url)));

for (const v of V.validation) {
  test(`validation: ${v.name}`, () => {
    if (v.error === null) {
      assert.doesNotThrow(() => Recipe.fromObject(v.recipe));
    } else {
      assert.throws(() => Recipe.fromObject(v.recipe), (e) => e instanceof RecipeError && e.message === v.error);
    }
  });
}

test('toObject round-trips (matches Python to_dict)', () => {
  for (const v of V.loads) assert.deepEqual(Recipe.fromObject(v.recipe).toObject(), v.recipe, v.name);
});
