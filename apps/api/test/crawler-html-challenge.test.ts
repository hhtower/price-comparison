import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isChallengeHtml } from '../src/crawler/response-guard.js';

// Reduced fixtures from output/platform-freshness-20261203/html-adapter-probe.json.
const ordinaryPages = [
  ['translation keys', '<title>Shop</title><script>window.lang={"item.captcha":"Human verification","auth.image_captcha":"Code"};</script><h1>ChatGPT Plus</h1>'],
  ['trade configuration', '<title>Gemini Pro</title><script>window.item={"login":false,"trade_captcha":0};</script>'],
  ['captcha product description', '<title>YesCaptcha verification tool</title><h1>YesCaptcha verification tool</h1><p>Captcha service for automation testing.</p>'],
  ['purchase form', '<title>Shop</title><h1>ChatGPT Plus</h1><p class="general captcha_status">Captcha: <input class="acg-input captcha-input" name="captcha"><img class="captcha"></p>'],
  ['widget styles', '<title>Shop</title><style>.acg-gocaptcha-trigger:hover{color:red}</style><h1>Gemini Pro</h1>'],
  ['recaptcha script', '<title>Shop</title><script src="https://www.google.com/recaptcha/api.js"></script><div class="g-recaptcha" data-sitekey="test">Verify you are human</div><h1>Product</h1>'],
  ['turnstile widget', '<title>Shop</title><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><div class="cf-turnstile">Verify you are human</div><h1>Product</h1>'],
  ['hcaptcha widget', '<title>Shop</title><div class="h-captcha">Verify you are human</div><h1>Product</h1>'],
  ['inactive challenge copy', '<title>Shop</title><script>const message="verify you are human";</script><!-- checking your browser --><template><h1>Captcha challenge</h1></template><h1>Product</h1>'],
  ['normal product', '<title>Product</title><h1>Gemini Pro</h1><p>26.00</p>'],
  ['empty response', ''],
] as const;

for (const [name, html] of ordinaryPages) {
  test(`ordinary HTML is not a challenge: ${name}`, () => {
    assert.equal(isChallengeHtml(html), false);
  });
}

const challengePages = [
  ['Cloudflare options', '<title>Shop</title><script>window._cf_chl_opt={};</script>'],
  ['Cloudflare element', '<div id="cf-chl-widget">Please wait</div>'],
  ['Cloudflare waiting title', '<title>Just a moment...</title>'],
  ['human verification', '<h1>VERIFY THAT YOU ARE HUMAN</h1>'],
  ['split human verification', '<p>Verify&nbsp;<strong>you are</strong> human</p>'],
  ['browser checking', '<p>Checking your browser before accessing the site</p>'],
  ['JavaScript and cookie instruction', '<noscript>Enable JavaScript and cookies to continue</noscript>'],
  ['captcha title', '<title>CAPTCHA</title><form><input name="captcha"></form>'],
  ['captcha challenge title', '<title>Captcha challenge</title><script src="/captcha.js"></script>'],
  ['captcha verification title', '<title>Captcha Verification</title><div class="h-captcha"></div>'],
  ['security challenge title', '<title>Security challenge</title><div class="g-recaptcha"></div>'],
  ['captcha heading', '<title>Example site</title><h1>Captcha</h1><form><input name="captcha"></form>'],
  ['security challenge heading', '<h1>Security challenge</h1><div class="g-recaptcha"></div>'],
  ['human verification with products', '<h1>Verify you are human</h1><article>ChatGPT Plus 83.00</article>'],
] as const;

for (const [name, html] of challengePages) {
  test(`challenge HTML is detected: ${name}`, () => {
    assert.equal(isChallengeHtml(html), true);
  });
}
