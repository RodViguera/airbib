import { render } from 'preact';
import { App } from './ui/App';
import { store } from './ui/store';
import './styles.css';

store.init().then(() => render(<App />, document.getElementById('app')!)).catch((e: Error) => {
  document.getElementById('app')!.textContent = `airbib could not start: ${e.message}. Is browser storage (IndexedDB) blocked?`;
});
