import { describe, expect, it } from 'vitest';
import { PeopleDirectory } from '../../src/config';
import { assigneeLabel } from '../../src/services/issues';
import { cutTitle } from '../../src/text';

const people = new PeopleDirectory([
  { name: 'Timur Alimov', telegramUsername: 'timur', linearEmail: 'Timur.A@example.org' },
]);

describe('assigneeLabel', () => {
  it('uses the first word of the name in people.json, matching the email ignoring case', () => {
    expect(assigneeLabel({ assigneeName: 'timur.r@example.org', assigneeEmail: 'timur.r@example.org' }, people)).toBe('Timur');
  });

  it('uses the first word of the Linear name when the person is not in people.json', () => {
    expect(assigneeLabel({ assigneeName: 'Nilufar Sobirova', assigneeEmail: 'nilufar@example.org' }, people)).toBe('Nilufar');
  });

  it('never shows an email: the local part before digits or dots, capitalised', () => {
    expect(assigneeLabel({ assigneeName: 'nilufar.s2007@example.org', assigneeEmail: 'nilufar.s2007@example.org' }, people)).toBe('Nilufar');
    expect(assigneeLabel({ assigneeName: 'BOBUR99@example.org', assigneeEmail: 'BOBUR99@example.org' }, people)).toBe('Bobur');
    expect(assigneeLabel({ assigneeName: null, assigneeEmail: 'jasur_b@example.org' }, people)).toBe('Jasur_b');
  });

  it('falls back to a neutral word when nothing readable is left', () => {
    expect(assigneeLabel({ assigneeName: '2024@example.org', assigneeEmail: '2024@example.org' }, people)).toBe('Someone');
    expect(assigneeLabel({ assigneeName: null, assigneeEmail: null }, people)).toBe('Someone');
  });
});

describe('cutTitle', () => {
  it('leaves a title of up to 42 characters alone and puts it on one line', () => {
    expect(cutTitle('Book the\nhall')).toBe('Book the hall');
    expect(cutTitle('x'.repeat(42))).toBe('x'.repeat(42));
  });

  it('cuts at a word boundary with an ellipsis, within 42 characters', () => {
    const cut = cutTitle('Research prices for printing the UzSU flag and banners');
    expect(cut).toBe('Research prices for printing the UzSU…');
    expect(cut.length).toBeLessThanOrEqual(42);
  });

  it('cuts inside a word when there is no usable boundary', () => {
    expect(cutTitle('x'.repeat(60))).toBe(`${'x'.repeat(41)}…`);
  });

  it('does not leave dangling punctuation before the ellipsis', () => {
    expect(cutTitle('Publish and pin the approved event brief, then tell everyone')).toBe('Publish and pin the approved event brief…');
  });
});
