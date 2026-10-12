// Entry used only by tests/helper-integration.test.ts: the real helper entry point (runHelper),
// bundled and started as its own process, exactly as src/main/index.ts does under Electron.
import { runHelper } from '../../src/helper/main'

void runHelper(process.argv, (code) => process.exit(code))
