import { afterEach } from 'bun:test';

import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register({ url: 'http://localhost/' });

// Imported after the DOM exists: Testing Library binds `screen` to document.body at import time.
const { cleanup } = await import('@testing-library/react');

afterEach(cleanup);
