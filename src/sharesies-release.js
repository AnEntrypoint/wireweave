// A printed command runs on the sharer's machine, so it names a release tag and never a branch.
export const SHARESIES_TAG = 'v2.0.9';
export const SHARESIES_RUN_COMMAND = 'npx github:AnEntrypoint/sharesies#' + SHARESIES_TAG;

// The name goes inside double quotes in a shell: what means something there is left out.
export const shellName = (name) => String(name || '').replace(/["\`$!\\\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'Bot';
// The first release whose store lists a record that names only a store; before it there is no command to print.
export const SHARESIES_STORE_SINCE = 'v2.0.10';
const order = (tag) => tag.slice(1).split('.').reduce((sum, part) => sum * 1000 + Number(part), 0);
export const sharesiesStoreCommand = (code, name) => (order(SHARESIES_TAG) < order(SHARESIES_STORE_SINCE) ? ''
  : SHARESIES_RUN_COMMAND + ' store --pair ' + code + ' --name "' + shellName(name) + '"');
export const sharesiesBotCommand = (code, name) => SHARESIES_RUN_COMMAND + ' bot --pair ' + code + ' --name "' + shellName(name) + '"';
