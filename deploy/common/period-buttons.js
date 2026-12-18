export function createPeriodButtonUpdater(buttons, from, to, getRange) {
  let selected = null;
  return preferred => {
    const matches = [...buttons].filter(button => {
      const range = getRange(button.dataset.period);
      return range.from === from.value && range.to === to.value;
    });
    selected = matches.find(button => button.dataset.period === preferred)
      || matches.find(button => button === selected) || matches[0] || null;
    for (const button of buttons) button.setAttribute("aria-pressed", String(button === selected));
  };
}
