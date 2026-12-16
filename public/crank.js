// The server renders a readable UTC time for no-JavaScript clients. In a browser
// the same timestamp is shown in the viewer's zone, US style ("Oct 14, 2026, 9:12 AM"),
// or as a clock time ("9:12 AM") where the page marks it data-format="clock" and the time is
// from today in the viewer's zone (any other day keeps its date).
const formats = {
  precise: new Intl.DateTimeFormat('en-US', { month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit', second:'2-digit', fractionalSecondDigits:3 }),
  date: new Intl.DateTimeFormat('en-US', { month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit' }),
  clock: new Intl.DateTimeFormat('en-US', { hour:'numeric', minute:'2-digit' }),
};
const full = new Intl.DateTimeFormat('en-US', { dateStyle:'full', timeStyle:'long' });
function localizeTimes() {
  for (const time of document.querySelectorAll('time[datetime]')) {
    const date = new Date(time.dateTime);
    if (!Number.isNaN(date.getTime())) {
      const format = time.dataset.format === 'clock' && date.toDateString() !== new Date().toDateString() ? 'date' : time.dataset.format;
      time.textContent = (formats[format] ?? formats.date).format(date);
      time.title = full.format(date);
    }
  }
}
localizeTimes();
document.addEventListener('crank:page', localizeTimes);

// Keep the current destination visible when folding the secondary phone menu.
const compactRail = matchMedia('(max-width: 760px)');
function sizeRail() {
  for (const group of document.querySelectorAll('.rail details')) {
    group.open = !compactRail.matches || !!group.querySelector('[aria-current]');
  }
}
sizeRail();
compactRail.addEventListener('change', sizeRail);
document.addEventListener('crank:page', sizeRail);
