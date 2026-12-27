'use strict';

// Transport independent. The desktop adapter owns IPC, credential checks and dialogs.
module.exports = function register(ports) {
  ports.handle('project:snapshot', () => ports.need().snapshot());
  require('./flow')(ports);
  require('./chat')(ports);
  require('./cards')(ports);
  require('./review')(ports);
  require('./tree')(ports);
};
