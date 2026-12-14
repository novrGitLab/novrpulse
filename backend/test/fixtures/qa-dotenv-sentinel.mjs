// QA sentinel for the bare 'dotenv' specifier. The preload fixture
// (qa-synthetic-env.cjs) redirects both the ESM import and the CJS require of
// 'dotenv' to this module, so config() NEVER reads a real .env file.
function config() {
  return { parsed: {}, error: new Error('QA: dotenv config disabled') };
}
function configDotenv() {
  return config();
}
function parse() {
  return {};
}
function populate() {
  return {};
}
const api = { config, configDotenv, parse, populate, __qaStub: true };
export { config, configDotenv, parse, populate };
export default api;
