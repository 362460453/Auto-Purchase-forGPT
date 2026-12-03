const viewport = document.querySelector('#task-table-wrap');
const slider = document.querySelector('#task-horizontal-scroll');

function updateScrollRange() {
  const visibleWidth = viewport.clientWidth;
  if (!visibleWidth) return;
  const totalWidth = viewport.scrollWidth;
  slider.max = totalWidth - visibleWidth;
  slider.disabled = totalWidth <= visibleWidth;
  slider.style.setProperty('--thumb-width', `max(24px, ${100 * visibleWidth / totalWidth}%)`);
  slider.value = viewport.scrollLeft;
}

slider.addEventListener('input', () => { viewport.scrollLeft = slider.valueAsNumber; });
viewport.addEventListener('scroll', () => { slider.value = viewport.scrollLeft; }, { passive: true });

const resizeObserver = new ResizeObserver(updateScrollRange);
resizeObserver.observe(viewport);
resizeObserver.observe(viewport.querySelector('table'));
