import { describe, expect, it } from 'vitest';
import { parseBibtex, writeEntry, escapeSpecials } from '../src/lib/bibtex';
import { parseAuthors, parseName, isInitialsOnly, initialsConsistent, familyRelation, personsToBibtex, fixCaps, recoverCommaList } from '../src/lib/names';
import { normalizeDoi, looksTruncated } from '../src/lib/doi';
import { latexToUnicode } from '../src/lib/latex';
import { baseKey } from '../src/lib/keys';
import { importBibtex } from '../src/lib/cleanup';
import { emptyLibrary, entryToBibtex } from '../src/lib/model';
import { proposeNameChanges, splitDisplayName, scoreHit, applyRefresh } from '../src/lib/enrich';
import { mergeEntries, acceptItem, rejectItem } from '../src/lib/actions';
import type { Mapped } from '../src/lib/sources/crossref';

describe('bibtex parser', () => {
  it('reads braces, quotes, macros, concatenation and @string', () => {
    const r = parseBibtex(`@string{jfm = "J. Fluid Mech."}
junk text @ here
@Article{a2020x, author = {M{\\"u}ller, J. and Doe, A}, title = "On {DMD} \\& more", journal = jfm, month = jan, year = 2020, note = "a" # " b"}
@book(b, title={T})`);
    expect(r.errors).toEqual([]);
    expect(r.entries).toHaveLength(2);
    const a = r.entries[0];
    expect(a.type).toBe('article');
    expect(a.fields.journal).toBe('J. Fluid Mech.');
    expect(a.fields.title).toBe('On {DMD} \\& more');
    expect(a.fields.note).toBe('a b');
    expect(a.fields.year).toBe('2020');
    expect(r.entries[1].key).toBe('b');
  });
  it('recovers after a broken entry', () => {
    const r = parseBibtex(`@article{bad, title = {unclosed\n@article{good, title={ok}}`);
    expect(r.entries.map((e) => e.key)).toContain('good');
  });
  it('writes month macros and escapes & and % outside url/doi', () => {
    const out = writeEntry('article', 'k', { title: 'A & B 50%', month: 'jan', url: 'http://x?a=1&b=2' });
    expect(out).toContain('month = jan');
    expect(out).toContain('{A \\& B 50\\%}');
    expect(out).toContain('{http://x?a=1&b=2}');
    expect(escapeSpecials('a \\& b')).toBe('a \\& b');
  });
});

describe('names', () => {
  it('parses BibTeX name forms', () => {
    expect(parseName('van Oudheusden, Bas W.')).toMatchObject({ particle: 'van', family: 'Oudheusden', given: 'Bas W.' });
    expect(parseName('Juan de la Fuente')).toMatchObject({ given: 'Juan', particle: 'de la', family: 'Fuente' });
    expect(parseName('{Bernal Orozco}, R.')).toMatchObject({ family: 'Bernal Orozco', given: 'R.' });
    expect(parseName('Binion, Jr., T. W.')).toMatchObject({ family: 'Binion', suffix: 'Jr.', given: 'T. W.' });
    expect(parseName('Cede\\~{n}o, F. O.')).toMatchObject({ family: 'Cede\\~{n}o' });
  });
  it('detects and recovers malformed comma lists', () => {
    const r = parseAuthors('Dobson, J., Ooi, A. \\& Poon, E. K. W.');
    expect(r.malformed).toBe(true);
    expect(r.proposal!.map((p) => p.family)).toEqual(['Dobson', 'Ooi', 'Poon']);
    expect(recoverCommaList('{Bernal Orozco} R., {Huerta Chávez} O. M. and {Arias Montano} A.').map((p) => p.family))
      .toEqual(['Bernal Orozco', 'Huerta Chávez', 'Arias Montano']);
    expect(recoverCommaList('Aoki, Kazuo, Baranger, Celine').map((p) => `${p.family}|${p.given}`)).toEqual(['Aoki|Kazuo', 'Baranger|Celine']);
    expect(recoverCommaList('GREGORY J. SHEARD, KRIS RYAN').map((p) => p.family)).toEqual(['SHEARD', 'RYAN']);
    expect(parseAuthors('Smith, John and Doe, Jane').malformed).toBe(false);
  });
  it('initials logic', () => {
    for (const g of ['R.', 'J. A.', 'OC', 'J.-L.', 'E. K. W.']) expect(isInitialsOnly(g)).toBe(true);
    for (const g of ['Rodrigo', 'Bo', 'Jean-Luc', '']) expect(isInitialsOnly(g)).toBe(false);
    expect(initialsConsistent('R.', 'Rodrigo Andrés')).toBe(true);
    expect(initialsConsistent('J.-L.', 'Jean-Luc')).toBe(true);
    expect(initialsConsistent('R. A.', 'Rodrigo')).toBe(false);
    expect(initialsConsistent('R.', 'Pablo')).toBe(false);
    expect(familyRelation('Viguera', 'Viguera Pérez')).toBe('extends');
    expect(familyRelation('Mäkelä', 'Makela')).toBe('exact');
  });
  it('braces compound surnames with inner particles on output', () => {
    expect(personsToBibtex([{ family: 'García de la Fuente', given: 'J.' }, { family: 'Oudheusden', particle: 'van', given: 'B.' }]))
      .toBe('{García de la Fuente}, J. and van Oudheusden, B.');
  });
  it('fixes capitals', () => {
    expect(fixCaps('MCDONALD')).toBe('McDonald');
    expect(fixCaps("O'BRIEN")).toBe("O'Brien");
    expect(fixCaps('GARCIA DE LA FUENTE')).toBe('Garcia de la Fuente');
  });
});

describe('doi + latex + keys', () => {
  it('normalizes DOIs', () => {
    expect(normalizeDoi('https://doi.org/10.1016/j.x.2020.1')).toBe('10.1016/j.x.2020.1');
    expect(normalizeDoi('.org/10.1063/1.1596413')).toBe('10.1063/1.1596413');
    expect(normalizeDoi('doi:10.2514/1.J058809.')).toBe('10.2514/1.J058809');
    expect(normalizeDoi(').')).toBeNull();
    expect(looksTruncated('10.1146/annurev-fluid-010518-')).toBe(true);
  });
  it('converts LaTeX accents', () => {
    expect(latexToUnicode("Bello-Mill{\\'a}n")).toBe('Bello-Millán');
    expect(latexToUnicode('Cede\\~{n}o')).toBe('Cedeño');
  });
  it('generates JabRef-style keys', () => {
    const e = { authors: [{ family: 'Ogawa', given: 'T.' }], editors: [], fields: { year: '2021', title: 'Dynamic Burst Actuation' } };
    expect(baseKey(e)).toBe('ogawa2021dynamic');
    expect(baseKey({ ...e, authors: [{ family: 'Björck', given: 'A.' }], fields: { year: '1996', title: 'On the Numerical methods' } })).toBe('bjoerck1996numerical');
  });
});

const BIB = `@article{a1, author={Smith, J.}, title={Wake of a sphere at low Reynolds number}, journal={AIAA journal}, year={2020}, pages={1-10}, doi={https://doi.org/10.1234/abc}, file={:a1.pdf:PDF}, keywords={sphere, wake}}
@article{a1, author={Smith, J.}, title={Wake of a Sphere at Low Reynolds Number}, journal={AIAA Journal}, year={2020}, doi={10.1234/abc}}
@article{b2, author={BOYDEN, RICHMOND}, title={SOMETHING ENTIRELY DIFFERENT HERE}, journal={AIAA Journal}, year={8579}}
@article{c3, author={Dobson, J., Ooi, A. \\& Poon, E.}, title={Third paper}, year={2001}, month={January}}`;

describe('import pipeline', () => {
  it('applies auto fixes and queues the rest', () => {
    const { lib, report } = importBibtex(BIB, 't.bib', emptyLibrary());
    expect(lib.entries).toHaveLength(4);
    expect(report.removedFileLinks).toBe(1);
    const a = lib.entries[0];
    expect(a.fields.file).toBeUndefined();
    expect(a.fields.pages).toBe('1--10');
    expect(a.fields.doi).toBe('10.1234/abc');
    expect(a.fields.journal).toBe('AIAA Journal');
    expect(a.tags).toEqual(['sphere', 'wake']);
    const kinds = lib.review.map((r) => r.kind).sort();
    expect(kinds).toEqual(expect.arrayContaining(['duplicate', 'duplicate-key', 'caps-names', 'caps-title', 'field-check', 'author-list']));
    // malformed list exported verbatim until resolved
    expect(entryToBibtex(lib.entries[3])).toContain('Dobson, J., Ooi, A. \\& Poon, E.');
    expect(lib.entries[3].fields.month).toBe('jan');
    // nothing merged automatically
    expect(lib.entries.filter((e) => e.key === 'a1')).toHaveLength(2);
  });
  it('merges only on request, keeps old key as alias, unions tags', () => {
    const { lib } = importBibtex(BIB, 't.bib', emptyLibrary());
    const [x, y] = lib.entries;
    y.key = 'a1b'; y.tags = ['jet'];
    mergeEntries(lib, x.id, y.id, {});
    expect(lib.entries).toHaveLength(3);
    expect(lib.entries[0].fields.ids).toBe('a1b');
    expect(lib.entries[0].tags).toEqual(['sphere', 'wake', 'jet']);
    expect(lib.review.some((r) => r.entryIds.includes(y.id))).toBe(false);
  });
  it('accepting an author-list proposal replaces the verbatim string; rejecting is remembered', () => {
    const { lib } = importBibtex(BIB, 't.bib', emptyLibrary());
    const al = lib.review.find((r) => r.kind === 'author-list')!;
    const e = acceptItem(lib, al)!;
    expect(e.rawNames).toBeUndefined();
    expect(entryToBibtex(e)).toContain('Dobson, J. and Ooi, A. and Poon, E.');
    const ct = lib.review.find((r) => r.kind === 'caps-title')!;
    rejectItem(lib, ct);
    expect(lib.entries.find((x) => x.id === ct.entryIds[0])!.dismissed).toContain('ct');
  });
});

describe('enrichment (offline, mocked sources)', () => {
  const entry = () => {
    const { lib } = importBibtex(`@article{v, author={Viguera, R. and Tanaka, K.}, title={Plasma actuators}, year={2024}, volume={3}, doi={10.9999/xyz}}`, 't.bib', emptyLibrary());
    return { lib, e: lib.entries[0] };
  };
  const mapped = (authors: Mapped['authors']): Mapped => ({ type: 'article', fields: { title: 'Plasma actuators', year: '2024', volume: '4', journal: 'Aerospace' }, authors, editors: [], source: 'Crossref', url: 'https://api.crossref.org/works/10.9999/xyz' });

  it('fills missing fields, reports conflicts, never overwrites', () => {
    const { e } = entry();
    const { filled, items } = applyRefresh(e, mapped([]));
    expect(filled).toContain('journal');
    expect(e.fields.volume).toBe('3');
    expect(items.map((i) => (i.data as { field: string }).field)).toEqual(['volume']);
  });

  it('expands initials from publisher, ORCID and OpenAlex with sources', async () => {
    const { e } = entry();
    const changes = await proposeNameChanges(e, mapped([{ family: 'Viguera', given: 'R.', orcid: '0000-0001-0000-0001' }, { family: 'Tanaka', given: 'Kenji' }]), {
      orcid: async () => ({ given: 'Rodrigo', family: 'Viguera Pérez', url: 'https://orcid.org/0000-0001-0000-0001' }),
      openalex: async () => ({ url: 'https://openalex.org/W1', areas: [], authorships: [{ author: { display_name: 'Rodrigo Viguera Pérez' } }] }),
    });
    const v = changes.find((c) => c.index === 0)!;
    expect(v.proposed).toMatchObject({ given: 'Rodrigo', family: 'Viguera Pérez', orcid: '0000-0001-0000-0001' });
    expect(v.sources.map((s) => s.source).sort()).toEqual(['ORCID', 'OpenAlex']);
    expect(v.notes.join(' ')).toMatch(/Surname extended/);
    expect(v.notes.join(' ')).toMatch(/only gives initials/);
    const t = changes.find((c) => c.index === 1)!;
    expect(t.proposed.given).toBe('Kenji');
    expect(t.sources[0].source).toBe('Crossref');
    expect(t.confidence).toBe('high');
  });

  it('ignores inconsistent full names', async () => {
    const { e } = entry();
    const changes = await proposeNameChanges(e, mapped([{ family: 'Viguera', given: 'Pablo' }, { family: 'Tanaka', given: 'K.' }]), {
      orcid: async () => null, openalex: async () => null,
    });
    expect(changes).toEqual([]);
  });

  it('splits OpenAlex display names around the known family', () => {
    expect(splitDisplayName('Jean-Luc Aider', 'Aider')).toEqual({ given: 'Jean-Luc', family: 'Aider' });
    expect(splitDisplayName('Aider Jean-Luc', 'Aider')).toBeNull();
  });

  it('scores Crossref search hits conservatively', () => {
    const { e } = entry();
    e.fields.title = 'Plasma actuators for separation control on airfoils';
    const good = scoreHit(e, { DOI: '10.1/x', title: ['Plasma Actuators for Separation Control on Airfoils'], author: [{ family: 'Viguera', given: 'Rodrigo' }], issued: { 'date-parts': [[2024]] } });
    expect(good.confidence).toBe('high');
    const bad = scoreHit(e, { DOI: '10.1/y', title: ['Plasma actuators: a review'], author: [{ family: 'Moreau', given: 'E.' }], issued: { 'date-parts': [[2007]] } });
    expect(bad.confidence).toBeNull();
  });
});
