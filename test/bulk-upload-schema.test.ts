import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATE_COLUMNS, TEMPLATE_HEADER, mapRow, templateCsv, validateHeaders } from '../src/bulk-upload/schema.ts';

describe('bulk upload schema', () => {
  describe('validateHeaders', () => {
    test('accepts the canonical template headers', () => {
      const r = validateHeaders(TEMPLATE_HEADER);
      assert.equal(r.ok, true);
      assert.deepEqual(Object.keys(r.mapping!), TEMPLATE_COLUMNS.map((c) => c.key));
    });

    test('accepts header aliases (case-insensitive)', () => {
      const r = validateHeaders(['Slug', 'TITLE', 'Short Description', 'About This Game', 'Made By', 'Grades', 'Subjects', 'Topics', 'Play URL', 'Embed']);
      assert.equal(r.ok, true);
    });

    test('accepts a subset of columns (only required ones)', () => {
      const r = validateHeaders(['slug', 'title']);
      assert.equal(r.ok, true);
      assert.equal(r.mapping!.slug, 0);
      assert.equal(r.mapping!.title, 1);
    });

    test('rejects a missing required column', () => {
      const r = validateHeaders(['title']);
      assert.equal(r.ok, false);
      assert.ok(r.errors!.some((e) => e.field === 'slug'));
    });

    test('rejects an unknown column', () => {
      const r = validateHeaders(['slug', 'title', 'banana']);
      assert.equal(r.ok, false);
      assert.ok(r.errors!.some((e) => e.field === 'header 3' && e.message.includes('banana')));
    });

    test('rejects a duplicate column', () => {
      const r = validateHeaders(['slug', 'slug', 'title']);
      assert.equal(r.ok, false);
      assert.ok(r.errors!.some((e) => e.message.includes('more than once')));
    });

    test('ignores empty header cells', () => {
      const r = validateHeaders(['slug', 'title', '']);
      assert.equal(r.ok, true);
    });
  });

  describe('mapRow', () => {
    const mapping = { slug: 0, title: 1, short_description: 2, about: 3, makers: 4, grades: 5, subjects: 6, topics: 7, play_url: 8, embed: 9 };

    test('maps a valid row', () => {
      const r = mapRow(['my-game', 'My Game', 'Short', 'About', 'Field Day Lab', 'Grades 5-8', 'Science', 'Physics', 'https://x.com/', 'yes'], mapping);
      assert.equal(r.ok, true);
      if (r.ok) {
        assert.equal(r.row.slug, 'my-game');
        assert.equal(r.row.title, 'My Game');
        assert.deepEqual(r.row.makers, ['Field Day Lab']);
        assert.deepEqual(r.row.grades, ['Grades 5-8']);
        assert.deepEqual(r.row.subjects, ['Science']);
        assert.deepEqual(r.row.topics, ['Physics']);
        assert.equal(r.row.play_url, 'https://x.com/');
        assert.equal(r.row.embed, true);
      }
    });

    test('trims and lowercases the slug', () => {
      const r = mapRow(['  My-Game  ', 'Title'], { slug: 0, title: 1 });
      assert.equal(r.ok, true);
      if (r.ok) assert.equal(r.row.slug, 'my-game');
    });

    test('rejects a row with no slug', () => {
      const r = mapRow(['', 'Title'], { slug: 0, title: 1 });
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(r.errors.some((e) => e.field === 'slug'));
    });

    test('rejects a row with no title', () => {
      const r = mapRow(['my-game', ''], { slug: 0, title: 1 });
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(r.errors.some((e) => e.field === 'title'));
    });

    test('rejects an invalid play_url', () => {
      const r = mapRow(['my-game', 'Title', '', '', '', '', '', '', 'not-a-url', ''], { slug: 0, title: 1, short_description: 2, about: 3, makers: 4, grades: 5, subjects: 6, topics: 7, play_url: 8, embed: 9 });
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(r.errors.some((e) => e.field === 'play_url'));
    });

    test('splits list fields on commas', () => {
      const r = mapRow(['g', 'T', '', '', 'A, B', 'Grades 5-8, Grades 9-12', '', '', '', ''], mapping);
      assert.equal(r.ok, true);
      if (r.ok) {
        assert.deepEqual(r.row.makers, ['A', 'B']);
        assert.deepEqual(r.row.grades, ['Grades 5-8', 'Grades 9-12']);
      }
    });

    test('defaults embed to true when empty', () => {
      const r = mapRow(['g', 'T'], { slug: 0, title: 1, embed: 2 });
      assert.equal(r.ok, true);
      if (r.ok) assert.equal(r.row.embed, true);
    });

    test('parses embed no as false', () => {
      const r = mapRow(['g', 'T', '', '', '', '', '', '', '', 'no'], mapping);
      assert.equal(r.ok, true);
      if (r.ok) assert.equal(r.row.embed, false);
    });

    test('rejects an over-length title instead of silently truncating', () => {
      const r = mapRow(['g', 'x'.repeat(201)], { slug: 0, title: 1 });
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(r.errors.some((e) => e.field === 'title' && e.message.includes('over 200')));
    });

    test('accepts a title at exactly the maximum length', () => {
      const r = mapRow(['g', 'x'.repeat(200)], { slug: 0, title: 1 });
      assert.equal(r.ok, true);
    });

    test('rejects an over-length short_description / about / play_url', () => {
      const short = mapRow(['g', 'T', 'x'.repeat(601)], { slug: 0, title: 1, short_description: 2 });
      assert.equal(short.ok, false);
      if (!short.ok) assert.ok(short.errors.some((e) => e.field === 'short_description'));

      const about = mapRow(['g', 'T', '', 'x'.repeat(5001)], { slug: 0, title: 1, about: 3 });
      assert.equal(about.ok, false);
      if (!about.ok) assert.ok(about.errors.some((e) => e.field === 'about'));

      const url = mapRow(['g', 'T', '', '', '', '', '', '', 'https://e.com/' + 'q'.repeat(1000)], mapping);
      assert.equal(url.ok, false);
      if (!url.ok) assert.ok(url.errors.some((e) => e.field === 'play_url'));
    });

    test('rejects an over-length list entry instead of truncating it', () => {
      const r = mapRow(['g', 'T', '', '', 'x'.repeat(201)], { slug: 0, title: 1, makers: 4 });
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(r.errors.some((e) => e.field === 'makers'));
    });
  });

  describe('templateCsv', () => {
    test('produces a header and one example row', () => {
      const csv = templateCsv();
      const lines = csv.trim().split('\n');
      assert.equal(lines.length, 2);
      assert.equal(lines[0], TEMPLATE_HEADER.join(','));
      // The example row is non-empty and starts with the example slug.
      assert.ok(lines[1].length > 0);
      assert.ok(lines[1].startsWith('my-game'));
    });

    test('the template headers round-trip through validateHeaders', () => {
      const r = validateHeaders(TEMPLATE_HEADER);
      assert.equal(r.ok, true);
    });
  });
});
