const copyButton = document.getElementById('copy-protocol');
const copyStatus = document.getElementById('copy-status');
let protocolText;

copyButton.hidden = false;
copyButton.addEventListener('click', async () => {
  if (copyButton.disabled) return;
  copyButton.disabled = true;
  copyStatus.textContent = '';
  try {
    if (!protocolText) {
      const response = await fetch('/assets/access/catalog-feed.txt', { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('protocol unavailable');
      const text = await response.text();
      if (!text.startsWith('# 拾价采集协议 v1')) throw new Error('invalid protocol document');
      protocolText = text;
    }
    await navigator.clipboard.writeText(protocolText);
    copyStatus.textContent = '已复制';
  } catch {
    copyStatus.textContent = '复制失败，请下载协议';
  } finally {
    copyButton.disabled = false;
  }
});

const sectionLinks = [...document.querySelectorAll('.page-nav a')];
const sections = sectionLinks.map(link => document.querySelector(link.getAttribute('href')));
let navigationFrame;

function updateNavigation() {
  navigationFrame = undefined;
  const offset = parseFloat(getComputedStyle(sections[0]).scrollMarginTop) || 0;
  let current = 0;
  for (const [index, section] of sections.entries()) {
    if (section.getBoundingClientRect().top <= offset + 1) current = index;
  }
  // 末节较短时无法滚到顶部，滚至页底仍应选中最后一节。
  if (window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2) {
    current = sections.length - 1;
  }
  sectionLinks.forEach((link, index) => {
    if (index === current) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  });
}

function scheduleNavigation() {
  navigationFrame ??= requestAnimationFrame(updateNavigation);
}

window.addEventListener('scroll', scheduleNavigation, { passive: true });
window.addEventListener('resize', scheduleNavigation);
window.addEventListener('hashchange', scheduleNavigation);
window.addEventListener('load', scheduleNavigation);
document.addEventListener('toggle', scheduleNavigation, true);
updateNavigation();
