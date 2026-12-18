'use strict';
const { RVEmpirBusPlatform, PLATFORM_NAME } = require('./platform');

module.exports = (api) => {
  api.registerPlatform(PLATFORM_NAME, RVEmpirBusPlatform);
};
