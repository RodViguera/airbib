import { describe, expect, it } from 'vitest';
import { importBibtex } from '../src/lib/cleanup';
import { emptyLibrary } from '../src/lib/model';
import { acceptableBases, baseKey, keyTitlePart } from '../src/lib/keys';
import { acceptItem, trashEntries, restoreEntries } from '../src/lib/actions';
import { brokenness } from '../src/lib/broken';

const lib = (bib: string) => importBibtex(bib, 't.bib', emptyLibrary()).lib;
const kf = (l: ReturnType<typeof lib>) => l.review.filter((r) => r.kind === 'key-format');

describe('key format', () => {
  it('surname without particles, year, first significant word, lowercase', () => {
    const k = (family: string, title: string, particle?: string) => baseKey({ authors: [{ family, given: 'A.', particle }], editors: [], fields: { year: '2010', title } });
    expect(k('Oudheusden', 'On the PIV-based pressure', 'van')).toBe('oudheusden2010piv');
    expect(k('Le Clainche', 'Flow analysis')).toBe('le2010flow');
    expect(k('Bello-Millán', 'The Wake')).toBe('bello2010wake');
    expect(keyTitlePart('Eckert–Weise effect')).toBe('eckert');
    expect(keyTitlePart('Aeroacoustics.[analysis of sound]')).toBe('aeroacoustics');
    expect(keyTitlePart('In-flight measurements')).toBe('in');
  });
  it('accepts legacy spellings, flags the rest', () => {
    const l = lib(`@article{bjoerck1996numerical, author={Bj{\\"o}rck, A.}, title={Numerical methods}, year={1996}}
@article{komuro2018gas-heating, author={Komuro, A.}, title={Gas-heating effects}, year={2018}}
@article{fooA, author={Smith, J.}, title={The wake of a sphere}, year={2001}}
@article{Gad-el-Hak_2000, author={Gad-el-Hak, M.}, title={Flow control}, year={2000}}
@article{nokey, title={No author here}, year={2000}}
@article{noyear, author={Smith, J.}, title={No year here}, year={0054}}
@article{org1, author={{NASA}}, title={untitled}, year={2001}}`);
    expect(acceptableBases(l.entries[0])).toContain('bjoerck1996numerical');
    const items = kf(l);
    expect(items.map((r) => (r.data as { current: string }).current).sort()).toEqual(['Gad-el-Hak_2000', 'fooA', 'org1']);
    expect(items.find((r) => (r.data as { current: string }).current === 'org1')!.confidence).toBe('low');
    expect(items.find((r) => (r.data as { current: string }).current === 'fooA')!.data).toMatchObject({ proposed: 'smith2001wake' });
  });
  it('renames with the old key as alias, avoiding collisions case-insensitively', () => {
    const l = lib(`@article{smith2001wake, author={Smith, J.}, title={Wake one}, year={2001}}
@article{SmithWake, author={Smith, J.}, title={Wake two}, year={2001}}`);
    const it = kf(l)[0];
    const e = acceptItem(l, it)!;
    expect(e.key).toBe('smith2001wakea');
    expect(e.fields.ids).toBe('SmithWake');
    expect(kf(l)).toHaveLength(0);
  });
});

describe('bin and broken entries', () => {
  it('trash and restore keep everything', () => {
    const l = lib(`@article{a, author={Smith, J.}, title={untitled}, year={1628}}
@article{b, author={Doe, A.}, title={Wake of a sphere}, year={2020}, journal={JFM}, doi={10.1017/jfm.2020.1}}`);
    const before = l.review.length;
    const id = l.entries[0].id;
    trashEntries(l, [id]);
    expect(l.entries).toHaveLength(1);
    expect(l.trash).toHaveLength(1);
    expect(l.review.some((r) => r.entryIds.includes(id))).toBe(false);
    expect(restoreEntries(l, [id])).toBe(1);
    expect(l.entries).toHaveLength(2);
    expect(l.trash).toHaveLength(0);
    expect(l.review.length).toBe(before);
  });
  it('scores garbage above merely incomplete entries', () => {
    const l = lib(`@misc{junk, author={Vol and pp}, title={Microsoft Word - draft.docx}, year={0841}}
@article{old, author={Prandtl, L.}, title={Über Flüssigkeitsbewegung bei sehr kleiner Reibung}, year={1904}}`);
    const b = brokenness(l);
    expect(b[0].entry.key).toBe('junk');
    expect(b[0].score).toBeGreaterThanOrEqual(3);
    expect(b.find((x) => x.entry.key === 'old')!.score).toBeLessThan(2);
  });
});

describe('bib export options', () => {
  it('leaves abstracts out when asked, keeping them in the library', async () => {
    const { entryToBibtex, libraryToBibtex } = await import('../src/lib/model');
    const l = lib(`@article{a, author={Smith, J.}, title={Wake}, year={2001}, abstract={A long abstract.}}`);
    expect(entryToBibtex(l.entries[0], { omitFields: ['abstract'] })).not.toContain('abstract');
    expect(libraryToBibtex(l.entries)).toContain('A long abstract.');
    expect(l.entries[0].fields.abstract).toBe('A long abstract.');
  });
});
