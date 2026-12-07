(() => {
  const button = document.querySelector('#filelist-connect-continue');
  const status = document.querySelector('#filelist-connect-status');

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.classList.toggle('is-error', isError);
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    setStatus('Requesting FileList-only browser access…');
    try {
      const manifest = chrome.runtime.getManifest();
      const requestedPermissions = ['cookies', 'webRequest'];
      const requestedOrigins = ['https://filelist.io/*', 'https://*.filelist.io/*'];
      const declaredPermissions = new Set([
        ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : []),
        ...(Array.isArray(manifest.permissions) ? manifest.permissions : [])
      ]);
      const declaredOrigins = new Set([
        ...(Array.isArray(manifest.optional_host_permissions) ? manifest.optional_host_permissions : []),
        ...(Array.isArray(manifest.host_permissions) ? manifest.host_permissions : []),
        ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions.filter(value => String(value).includes('://')) : [])
      ]);
      const missingPermissions = requestedPermissions.filter(permission => !declaredPermissions.has(permission));
      const missingOrigins = requestedOrigins.filter(origin => !declaredOrigins.has(origin));
      if (missingPermissions.length || missingOrigins.length) {
        const missing = [...missingPermissions, ...missingOrigins].join(', ');
        throw new Error(`This installed extension build does not declare FileList access (${missing}). Reload YourTube in chrome://extensions, then reopen this page.`);
      }

      if (!chrome.permissions?.request) {
        throw new Error('This browser build cannot grant FileList access at runtime. Use the Chrome extension build and reload it from chrome://extensions.');
      }
      const granted = await chrome.permissions.request({
        permissions: requestedPermissions,
        origins: requestedOrigins
      });
      if (!granted) throw new Error('Allow FileList cookie and response access to continue.');
      setStatus('Opening FileList sign-in…');
      const result = await chrome.runtime.sendMessage({ type: 'yourtube:finish-filelist-signin' });
      if (!result?.ok) throw new Error(result?.error || 'Could not continue FileList sign-in.');
    } catch (error) {
      button.disabled = false;
      const message = String(error?.message || error || '');
      if (/only permissions specified in the manifest may be requested/i.test(message)) {
        setStatus('The loaded extension manifest is out of date or does not include FileList access. Reload YourTube from chrome://extensions, then reopen this page.', true);
      } else {
        setStatus(message || 'Could not request FileList access. Try again from Home Cinema.', true);
      }
    }
  });
})();
