// A printed command runs on the sharer's machine, so it names one release and never a branch. The command runs the
// package file of that release, which installs every dependency at the tested versions; the sum is the file's, from the
// release page, and zellous' daily check compares tag and sum with the newest release.
export const SHARESIES_TAG = 'v2.0.15';
export const SHARESIES_SHA256 = 'adbd3eaecc383a28aa2c1c19ca018e8d8788f1efc5c9ae12303277fc1819a4e1';
export const SHARESIES_FILE = 'sharesies-' + SHARESIES_TAG.slice(1) + '.tgz';
export const SHARESIES_FILE_URL = 'https://github.com/AnEntrypoint/sharesies/releases/download/' + SHARESIES_TAG + '/' + SHARESIES_FILE;
export const SHARESIES_RUN_COMMAND = 'npx -y ' + SHARESIES_FILE_URL;
export const SHARESIES_GITHUB_COMMAND = 'npx github:AnEntrypoint/sharesies#' + SHARESIES_TAG;

// npx checks no sum: the other two ways to run the same arguments, one that checks the file first and one without it.
export const sharesiesOtherCommands = (command) => {
  if (!command.startsWith(SHARESIES_RUN_COMMAND + ' ')) throw new Error('sharesies: not a command of this release');
  const args = command.slice(SHARESIES_RUN_COMMAND.length + 1);
  return {
    checked: 'curl -fsSLO ' + SHARESIES_FILE_URL + ' && echo "' + SHARESIES_SHA256 + '  ' + SHARESIES_FILE + '" | sha256sum -c && npx -y -p "$PWD/' + SHARESIES_FILE + '" sharesies ' + args,
    github: SHARESIES_GITHUB_COMMAND + ' ' + args,
  };
};

// The name goes inside double quotes in a shell: what means something there is left out.
export const shellName = (name) => String(name || '').replace(/["\`$!\\\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'Bot';
export const sharesiesStoreCommand = (code, name) => SHARESIES_RUN_COMMAND + ' store --pair ' + code + ' --name "' + shellName(name) + '"';
export const sharesiesBotCommand = (code, name) => SHARESIES_RUN_COMMAND + ' bot --pair ' + code + ' --name "' + shellName(name) + '"';
