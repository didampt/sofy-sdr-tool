const unavailable = 'La vérification de sécurité est momentanément indisponible. Veuillez réessayer.';
const challengeFailed = 'La vérification de sécurité a échoué. Veuillez réessayer.';

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const cleanup = () => {
      clearTimeout(timer);
      delete window.onSofyTurnstileLoad;
    };
    const fail = () => {
      cleanup();
      script.remove();
      reject(new Error(unavailable));
    };
    const timer = setTimeout(fail, 10_000);
    window.onSofyTurnstileLoad = () => {
      cleanup();
      resolve(window.turnstile);
    };
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onSofyTurnstileLoad';
    script.async = true;
    script.addEventListener('error', fail, { once: true });
    document.head.append(script);
  });
}

export function createSignupTurnstile(container) {
  let widgetId;
  let finish;
  const failChallenge = () => {
    finish?.();
    return true;
  };

  return {
    async getToken() {
      const turnstile = await loadTurnstile();
      container.hidden = false;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(failChallenge, 120_000);
        finish = token => {
          clearTimeout(timer);
          finish = undefined;
          if (token) resolve(token);
          else reject(new Error(challengeFailed));
        };
        try {
          widgetId ??= turnstile.render(container, {
            sitekey: container.dataset.sitekey,
            action: 'signup',
            language: 'fr',
            size: container.clientWidth < 300 ? 'compact' : 'normal',
            appearance: 'interaction-only',
            execution: 'execute',
            retry: 'never',
            'response-field': false,
            callback: token => finish?.(token),
            'expired-callback': failChallenge,
            'timeout-callback': failChallenge,
            'unsupported-callback': failChallenge,
            'error-callback': failChallenge
          });
          turnstile.execute(container);
        } catch (_) {
          failChallenge();
        }
      });
    },
    reset() {
      container.hidden = true;
      if (widgetId === undefined) return;
      try {
        window.turnstile.reset(widgetId);
      } catch (_) {
        widgetId = undefined;
        container.replaceChildren();
      }
    }
  };
}
