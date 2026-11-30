// Absolute path of the bundled worker.ts. electron-vite's `?modulePath` import emits worker.ts as a
// separate chunk of the main build and resolves to `join(__dirname, '<chunk>.js')` at run time.
// Kept in its own module so tests can replace it with a worker they bundle themselves.

import workerPath from './worker?modulePath'

export default workerPath
