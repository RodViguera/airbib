# airbib

A small personal reference manager that runs entirely in your browser. Your library is kept in **your own Google Drive**. There is no server, no account with us, and no database of ours.

- **Add by DOI.** Paste a DOI, a doi.org link, or a reference line copied from a bibliography. The metadata comes from Crossref, with doi.org content negotiation as a fallback for DataCite and other registries.
- **Import and clean up a `.bib` file.** Safe formatting fixes are applied automatically. Everything else goes to a **review queue**, and nothing is merged or overwritten without your click.
- **Author names.** Names given only as initials are expanded using the publisher record, ORCID and OpenAlex. Each expanded name keeps a ⚠ marker with links to the sources it came from, until you mark it as verified.
- **Sanity checks.** The app looks for broken titles (a journal name, a file name, "untitled", citation text), author fields that are really title words, URLs or citation lines, impossible years (often a volume number), and DOIs written in the wrong field. Entries with a broken title are matched to a DOI by author, year, journal, volume and page instead.
- **Name checks.** A proposed full name is weighed for and against: it must be in the same research field as the paper (an OpenAlex profile in another field means a namesake), and the app looks at whether the ORCID record lists the paper and at names already in your library.
- **Key format.** The rule is first author's surname (without particles like "van" or "de"), year, and the first significant title word, all lowercase, e.g. `oudheusden2010piv`. Keys that break the rule are offered for renaming, and the old key is kept as a biblatex alias (`ids`). Entries without a usable author, year or title are skipped.
- **Clean-out.** A "Likely broken entries" view scores entries by their problems. You can tick entries anywhere in Review and delete them in bulk. Deletions go to a bin, with Undo right afterwards and Restore in Settings.
- **Duplicates.** Possible duplicates are detected (same DOI, similar titles, same key) and shown side by side for you to decide.
- **Export.** `.bib` for LaTeX/Overleaf (your citation keys are preserved), a formatted bibliography to paste into Word or Google Docs (APA, IEEE, AIAA, Vancouver and more), and CSL-JSON.

## Use

Open https://rodviguera.github.io/airbib/. The app works locally in the browser straight away. Click **Connect Google Drive** to store the library in a Drive folder called `airbib`.

**Settings** (stored only in this browser, never written to Drive):
- Your e-mail. Crossref gives faster, "polite" access to callers who identify themselves.
- An OpenAlex API key (optional). It is used only to look up author names.

## Security and privacy

- The app requests only the `drive.file` Google permission. It can see **only the files it created**, not the rest of your Drive.
- The Google access token is kept in memory and is never stored. It lasts about an hour and is renewed on your next click near expiry, or after a reload. Unsaved changes wait safely in the browser.
- No secret exists in this repository. The OAuth client ID in `.env` is public by design and is restricted to this site's address.
- Metadata from the internet is always shown as text, never as HTML. A Content-Security-Policy blocks scripts from anywhere except this site and Google's sign-in script.

## Develop

```sh
npm install
npm run dev     # http://localhost:5173
npm test
npm run build
```

Pushing to `main` deploys to GitHub Pages through `.github/workflows/pages.yml`.

## Licences

The airbib code is MIT. Citation formatting uses [citeproc-js](https://github.com/Juris-M/citeproc-js), used unmodified under CPAL-1.0 through [citation-js](https://citation.js.org) (MIT) and loaded as a separate chunk. Citation styles come from the [CSL project](https://citationstyles.org) (CC BY-SA 3.0).
