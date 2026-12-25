/** A homepage with priced destination cards must not pass as "Search Results". */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { genericVerify } from '../../../11_Benchmark_Engine/modules/autonomous_navigator/genericVerifier.js';

const cards = (url) => ({
  url,
  headings: ['Find your next stay', 'Trending destinations'],
  bodyText: 'Search. 1,204 properties. 980 properties.',
  buttons: ['Search'],
  controls: [{ name: 'Search' }, { name: 'View deal' }, { name: 'Book now' }, { name: 'Choose dates' }],
  fields: [],
  counts: { priceTags: 6 },
});

test('the front page is never accepted as search results', () => {
  for (const url of ['https://www.booking.com/', 'https://www.booking.com/?aid=1', 'https://example.com/ar/', 'https://www.booking.com/index.en-gb.html']) {
    assert.equal(genericVerify(cards(url), 'Search Results').reached, false, url);
  }
});

test('a real results page is still accepted', () => {
  assert.equal(genericVerify(cards('https://www.booking.com/searchresults.html?ss=Dubai'), 'Search Results').reached, true);
});
