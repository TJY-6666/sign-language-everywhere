export function connectBimPlayer(avatar, onPlayback, url = '/avatar/bim.html') {
  let playerReady, handshake;
  const origin = new URL(url, location.href).origin;

  function receive({ source, origin: senderOrigin, data }) {
    if (source !== avatar.contentWindow || senderOrigin !== origin || data?.type !== 'companion.avatar') return;
    if (data.ready) handshake?.resolve();
    else if (data.error && data.serial === undefined) handshake?.reject(Error(data.error));
    else onPlayback(data);
  }
  addEventListener('message', receive);

  return {
    prepare() {
      if (playerReady) return playerReady;
      if (avatar.hasAttribute('src')) {
        const replacement = avatar.cloneNode();
        replacement.removeAttribute('src');
        avatar.replaceWith(replacement);
        avatar = replacement;
      }
      handshake = Promise.withResolvers();
      const { promise, reject } = handshake;
      const timeout = setTimeout(() => reject(Error('Avatar startup timed out.')), 15000);
      playerReady = promise;
      void promise.then(() => clearTimeout(timeout), () => {
        clearTimeout(timeout);
        playerReady = null;
      });
      avatar.src = url;
      return promise;
    },
    post(action, data = {}) {
      avatar.contentWindow.postMessage({ target: 'companion.avatar', action, ...data }, origin);
    },
    dispose() { removeEventListener('message', receive); },
  };
}
