import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './index.css';
import { initWebSentry } from './sentry.ts';

void initWebSentry();

createRoot(document.getElementById('root')!).render(<App />);
