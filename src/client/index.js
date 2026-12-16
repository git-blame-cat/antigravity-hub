import { initRuntime } from './runtime.js';
import { initCompatWindowFiles } from './compat-window-files.js';
import { initCopySanitizer } from './copy-sanitizer.js';
import { startLifecycle } from './routing-lifecycle.js';

function bootAntigravityQuotaInjector(fromDcl = false) {
  if (!initRuntime(fromDcl, bootAntigravityQuotaInjector)) {
    return;
  }
  initCompatWindowFiles();
  initCopySanitizer();
  startLifecycle();
}

bootAntigravityQuotaInjector(false);
