import { describe, expect, it } from 'vitest';
import { importBibtex } from '../src/lib/cleanup';
import { emptyLibrary, type Entry } from '../src/lib/model';
import { titleProblems, junkAuthorIndexes, entryChecks, doisElsewhere, runChecks, upgradeChecks, CHECKS_VERSION } from '../src/lib/checks';
import { isPlausibleYear, usableYear, yearFromDoi } from '../src/lib/years';
import { baseKey } from '../src/lib/keys';
import { proposeNameChanges, areaEvidence, buildNameIndex, scoreHitNoTitle, applyRefresh, type NameFetchers } from '../src/lib/enrich';
import { acceptItem } from '../src/lib/actions';
import type { Mapped } from '../src/lib/sources/crossref';
import type { OpenAlexAuthor } from '../src/lib/sources/scholars';

const one = (bib: string) => { const { lib } = importBibtex(bib, 't.bib', emptyLibrary()); return { lib, e: lib.entries[0] }; };

describe('years', () => {
  it('plausibility and usable year', () => {
    for (const y of ['0054', '2738', '1628', '1352', '0751', '']) expect(isPlausibleYear(y)).toBe(false);
    for (const y of ['1848', '1999', '2024']) expect(isPlausibleYear(y)).toBe(true);
    expect(usableYear({ fields: { year: '1628' } })).toBe('');
    expect(usableYear({ fields: { year: '9403', date: '2015-03-01' } })).toBe('2015');
  });
  it('implausible years do not leak into keys', () => {
    expect(baseKey({ authors: [{ family: 'Spohn', given: 'A.' }], editors: [], fields: { year: '2368', title: 'Flow separations' } })).toBe('spohnflow');
  });
  it('reads years from DOIs', () => {
    expect(yearFromDoi('10.1016/j.ijheatmasstransfer.2020.119684')?.year).toBe('2020');
    expect(yearFromDoi('10.2514/6.2019-1234')?.year).toBe('2019');
    expect(yearFromDoi('10.1016/0045-7930(85)90003-6')?.year).toBe('1985');
    expect(yearFromDoi('10.1007/s00348-020-03002-2')?.year).toBe('2020');
    expect(yearFromDoi('10.1063/1.1596413')).toBeNull();
  });
  it('flags implausible and contradicted years with a suggestion', () => {
    const { lib } = importBibtex(`@article{a, author={Chen, L.}, title={Heat transfer on a backward-facing step}, year={8579}, doi={10.1016/j.ijheatmasstransfer.2020.119684}}
@article{b, author={Chen, L.}, title={Another heat transfer measurement study}, year={2016}, doi={10.1016/j.ijheatmasstransfer.2020.119685}}`, 't.bib', emptyLibrary());
    const fc = lib.review.filter((r) => r.kind === 'field-check');
    expect(fc).toHaveLength(2);
    expect(fc[0].data).toMatchObject({ field: 'year', suggestion: '2020' });
    expect(fc[0].confidence).toBe('high');
    expect(fc[1].confidence).toBe('medium');
    acceptItem(lib, fc[0], { newValue: '2020' });
    expect(lib.entries[0].fields.year).toBe('2020');
    expect(lib.review.filter((r) => r.kind === 'field-check' && r.entryIds[0] === lib.entries[0].id)).toHaveLength(0);
  });
});

describe('titles', () => {
  const v = new Set(['journal of aircraft', 'experiments in fluids']);
  const tp = (title: string, extra: Partial<Entry['fields']> = {}) => titleProblems({ fields: { title, ...extra }, authors: [] }, v);
  it('spots broken titles', () => {
    expect(tp('JOURNAL OF AIRCRAFT')).toContain('journal-name');
    expect(tp('Experiments in Fluids')).toContain('journal-name');
    expect(tp('Journal of Propulsion and Power')).toContain('journal-name');
    expect(tp('asai2001novel.pdf')).toContain('file-name');
    expect(tp('Microsoft Word - CRM dynamic data Final.docx')).toContain('file-name');
    expect(tp('untitled')).toContain('placeholder');
    expect(tp('J. Fluid Mech. (2018), vol. 855, R1, doi:10.1017/jfm')).toContain('citation-fragment');
    expect(tp('IEEE TRANSACTIONS ON AUTOMATIC CONTROL, VOL. AC-29, NO. 8')).toContain('citation-fragment');
  });
  it('leaves real titles alone', () => {
    for (const t of ['Review of particle drag models', 'Progress in analysis and prediction of dynamic stall', 'Particle image velocimetry',
      'Advances in high speed jet aeroacoustics', 'On the wake of a sphere', '不連続格子による３次元差分法を用いた波形合成'])
      expect(tp(t)).toEqual([]);
  });
});

describe('authors', () => {
  it('detects junk and title words in the author field', () => {
    const { e } = one(`@article{x, author={Design, Experimental and Observation, Large and Systems}, title={Experimental Design and Observation for Large Systems}}`);
    expect(junkAuthorIndexes(e)).toEqual([0, 1, 2]);
    const { e: e2 } = one(`@article{y, author={Citation: AIP Conference Proceedings and 60 (2014); doi and View online http://dx.doi.org/10.1063/1.4902575 and Aoki, Kazuo}, title={Taylor vortex flow}}`);
    const bad = junkAuthorIndexes(e2);
    expect(bad.length).toBeGreaterThanOrEqual(2);
    expect(bad).not.toContain(e2.authors.findIndex((p) => p.family === 'Aoki'));
    const { e: e3 } = one(`@article{z, author={Dandois, Julien and Flow, A.}, title={Flow control of a separated flow}}`);
    expect(junkAuthorIndexes(e3)).toEqual([]); // "doi" inside Dandois; one title-word coincidence
  });
  it('finds DOIs hiding in other fields and proposes them', () => {
    const { lib, e } = one(`@inproceedings{k, author={Smith, J.}, title={Supersonic cavity}, abstract={Experiments in Fluids, https://doi.org/10.1007/s00348-023-03648-1}}`);
    expect(doisElsewhere(e)[0]).toMatchObject({ doi: '10.1007/s00348-023-03648-1', field: 'abstract' });
    const s = lib.review.find((r) => r.kind === 'doi-suggestion')!;
    expect(s.data).toMatchObject({ salvaged: true, doi: '10.1007/s00348-023-03648-1' });
    acceptItem(lib, s);
    expect(lib.entries[0].fields.doi).toBe('10.1007/s00348-023-03648-1');
    expect(lib.review.some((r) => r.kind === 'doi-suggestion')).toBe(false);
  });
  it('accepting an author-check removes only the flagged names', () => {
    const { lib } = one(`@article{a, author={Smith, J. and Vol and pp}, title={Something real about jets}}`);
    const it = lib.review.find((r) => r.kind === 'author-check')!;
    acceptItem(lib, it);
    expect(lib.entries[0].authors.map((p) => p.family)).toEqual(['Smith']);
  });
});

describe('checks lifecycle', () => {
  it('runs once on old libraries, respects rejections, re-runs after edits', () => {
    const { lib } = importBibtex(`@article{a, author={Smith, J.}, title={untitled}, year={2020}}`, 't.bib', emptyLibrary());
    expect(lib.meta.checksVersion).toBe(CHECKS_VERSION);
    lib.meta.checksVersion = 1;
    lib.review = [];
    expect(upgradeChecks(lib)).toBe(true);
    const tc = lib.review.find((r) => r.kind === 'title-check')!;
    expect(tc).toBeTruthy();
    expect(upgradeChecks(lib)).toBe(false);
    // reject -> not proposed again
    lib.entries[0].dismissed = ['tc:untitled'];
    runChecks(lib);
    expect(lib.review.some((r) => r.kind === 'title-check')).toBe(false);
    // edit the title -> nothing to flag
    lib.entries[0].fields.title = 'Wake of a sphere';
    lib.entries[0].dismissed = [];
    runChecks(lib, [lib.entries[0].id]);
    expect(lib.review.some((r) => r.kind === 'title-check')).toBe(false);
  });
});

describe('refresh with broken data', () => {
  const m: Mapped = { type: 'article', fields: { title: 'Dynamic stall of pitching airfoils', year: '2019', journal: 'Journal of Aircraft' },
    authors: [{ family: 'Lee', given: 'Kim' }], editors: [], source: 'Crossref', url: 'u' };
  it('proposes the record title with high confidence when ours is a journal name', () => {
    const { e } = one(`@article{a, author={Lee, K.}, title={JOURNAL OF AIRCRAFT}, journal={Journal of Aircraft}, year={2019}, doi={10.2514/1.C000001}}`);
    const { items } = applyRefresh(e, m);
    const t = items.find((i) => (i.data as { field: string }).field === 'title')!;
    expect(t.confidence).toBe('high');
    expect(t.summary).toMatch(/journal/);
  });
  it('fills missing authors and offers to replace junk ones', () => {
    const { e } = one(`@article{a, title={Dynamic stall of pitching airfoils}, year={2019}, doi={10.2514/1.C000001}}`);
    applyRefresh(e, m);
    expect(e.authors[0].family).toBe('Lee');
    const { e: e2 } = one(`@article{b, author={Vol and pp}, title={Dynamic stall of pitching airfoils}, year={9403}, doi={10.2514/1.C000001}}`);
    const { items } = applyRefresh(e2, m);
    expect(items.find((i) => (i.data as { field: string }).field === 'author')?.confidence).toBe('high');
    expect(items.find((i) => (i.data as { field: string }).field === 'year')?.summary).toMatch(/not a valid year/);
  });
});

describe('title-free DOI matching', () => {
  it('needs the first author plus several other matches', () => {
    const { e } = one(`@article{a, author={Bearman, P. W.}, title={bearman1972investigation.PDF}, journal={Journal of Fluid Mechanics}, year={1972}, volume={53}, pages={451--467}}`);
    const good = scoreHitNoTitle(e, { DOI: '10.1017/S0022112072000254', title: ['An investigation of the forces on flat plates'], author: [{ family: 'Bearman', given: 'P. W.' }], issued: { 'date-parts': [[1972]] }, 'container-title': ['Journal of Fluid Mechanics'], volume: '53', page: '451-467' });
    expect(good.confidence).toBe('high');
    const weak = scoreHitNoTitle(e, { DOI: '10.1/x', title: ['Other'], author: [{ family: 'Bearman', given: 'P.' }], issued: { 'date-parts': [[1980]] }, 'container-title': ['Physics of Fluids'] });
    expect(weak.confidence).toBeNull();
  });
});

describe('name plausibility', () => {
  const mapped = (authors: Mapped['authors']): Mapped => ({ type: 'article', fields: { title: 'Plasma actuators' }, authors, editors: [], source: 'Crossref', url: 'cr' });
  const urologist: OpenAlexAuthor = { id: 'A1', url: 'https://openalex.org/A1', displayName: 'Ramón Viguera', worksCount: 80,
    areas: [{ domain: 'Health Sciences', field: 'Medicine', subfield: 'Urology', count: 60 }, { domain: 'Health Sciences', field: 'Medicine', subfield: 'Oncology', count: 20 }] };
  const engineer: OpenAlexAuthor = { ...urologist, displayName: 'Rodrigo Viguera', areas: [{ domain: 'Physical Sciences', field: 'Engineering', subfield: 'Aerospace Engineering', count: 12 }] };
  const work = { url: 'https://openalex.org/W1', areas: [{ domain: 'Physical Sciences', field: 'Engineering', subfield: 'Aerospace Engineering' }],
    authorships: [{ raw_author_name: 'R. Viguera', author: { id: 'https://openalex.org/A1', display_name: 'Ramón Viguera' } }] };
  const fx = (author: OpenAlexAuthor, worksList: string[] | null = null): NameFetchers => ({
    orcid: async () => null, openalex: async () => work, openalexAuthor: async () => author, orcidWorks: async () => (worksList ? new Set(worksList) : null),
  });
  const entry = () => one(`@article{v, author={Viguera, R.}, title={Plasma actuators}, year={2024}, doi={10.9999/xyz}}`);

  it('area check: a profile in another field forces low confidence', async () => {
    const { e } = entry();
    const [c] = await proposeNameChanges(e, mapped([{ family: 'Viguera', given: 'R.' }]), fx(urologist));
    expect(c.proposed.given).toBe('Ramón');
    expect(c.confidence).toBe('low');
    expect(c.evidence!.some((x) => x.sign === '-' && /Medicine/.test(x.text))).toBe(true);
    expect(areaEvidence(engineer, work.areas)!.sign).toBe('+');
  });

  it('prefers the name as printed on the paper', async () => {
    const { e } = entry();
    const w2 = { ...work, authorships: [{ raw_author_name: 'Rodrigo Viguera', author: { id: 'https://openalex.org/A1', display_name: 'Ramón Viguera' } }] };
    const [c] = await proposeNameChanges(e, mapped([{ family: 'Viguera', given: 'R.' }]), { ...fx(engineer), openalex: async () => w2 });
    expect(c.proposed.given).toBe('Rodrigo');
    expect(c.sources[0].source).toBe('OpenAlex (as printed)');
  });

  it('library contradiction (same coauthors, other first name) forces low', async () => {
    const { lib } = importBibtex(`@article{o, author={Viguera, Raúl and Tanaka, K.}, title={Older paper}, year={2020}}
@article{v, author={Viguera, R. and Tanaka, K.}, title={Plasma actuators}, year={2024}, doi={10.9999/xyz}}`, 't.bib', emptyLibrary());
    const e = lib.entries[1];
    const w2 = { ...work, authorships: [{ raw_author_name: 'Rodrigo Viguera', author: { id: 'https://openalex.org/A1', display_name: 'Rodrigo Viguera' } }] };
    const [c] = await proposeNameChanges(e, mapped([{ family: 'Viguera', given: 'R.' }, { family: 'Tanaka', given: 'K.' }]), { ...fx(engineer), openalex: async () => w2 }, buildNameIndex(lib.entries));
    expect(c.confidence).toBe('low');
    expect(c.evidence!.some((x) => x.sign === '-' && /Raúl/.test(x.text))).toBe(true);
  });

  it('library alone can propose a name when it shares coauthors', async () => {
    const { lib } = importBibtex(`@article{o, author={Viguera, Rodrigo and Tanaka, K.}, title={Older paper}, year={2020}}
@article{v, author={Viguera, R. and Tanaka, K.}, title={Plasma actuators}, year={2024}}`, 't.bib', emptyLibrary());
    const [c] = await proposeNameChanges(lib.entries[1], null, { orcid: async () => null, openalex: async () => null }, buildNameIndex(lib.entries));
    expect(c.proposed.given).toBe('Rodrigo');
    expect(c.sources[0].source).toBe('your library');
    expect(c.confidence).toBe('medium');
  });

  it('ORCID listing the paper makes it high', async () => {
    const { e } = entry();
    const [c] = await proposeNameChanges(e, mapped([{ family: 'Viguera', given: 'R.', orcid: '0000-0001-0000-0001' }]), {
      orcid: async () => ({ given: 'Rodrigo', family: 'Viguera', url: 'https://orcid.org/0000-0001-0000-0001' }),
      openalex: async () => null, orcidWorks: async () => new Set(['10.9999/xyz']),
    });
    expect(c.confidence).toBe('high');
  });
});
