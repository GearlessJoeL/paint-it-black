import { onLanguageChange, t } from './shared/i18n.js';

export function createApiModelPicker({ select, input, manual, back, defaultLabel }) {
  const label = select.labels[0];
  const custom = new Option(t('modelPicker.enterModelId'), '__paint_it_black_custom_model__');
  let models = [];
  let selectedValue = '';
  let emptyLabel = defaultLabel || '';

  function renderOptions() {
    custom.textContent = t('modelPicker.enterModelId');
    const options = [new Option(emptyLabel || t('modelPicker.providerDefault'), '')];
    const modelIds = new Set();
    for (const { id, label: name } of models) {
      if (!id || modelIds.has(id)) continue;
      modelIds.add(id);
      options.push(new Option(name || id, id));
    }
    if (selectedValue && !modelIds.has(selectedValue)) {
      options.push(new Option(selectedValue, selectedValue));
    }
    select.replaceChildren(...options, custom);
    select.value = selectedValue;
  }

  function showManual(editing) {
    manual.hidden = !editing;
    select.hidden = editing;
    if (label) label.htmlFor = editing ? input.id : select.id;
  }

  function notifyChange() {
    select.dispatchEvent(new Event('input', { bubbles: true }));
  }

  select.addEventListener('change', () => {
    if (select.selectedOptions[0] !== custom) {
      selectedValue = select.value;
      return;
    }
    input.value = selectedValue;
    showManual(true);
    input.focus();
    input.select();
    notifyChange();
  });

  back.addEventListener('click', () => {
    selectedValue = input.value.trim();
    showManual(false);
    renderOptions();
    select.focus();
    notifyChange();
  });

  onLanguageChange(() => {
    renderOptions();
  });

  renderOptions();
  return {
    get value() {
      return manual.hidden ? selectedValue : input.value.trim();
    },
    setModels(choices, placeholder) {
      models = choices;
      emptyLabel = placeholder ?? defaultLabel ?? '';
      renderOptions();
    },
    setValue(value) {
      selectedValue = String(value || '').trim();
      showManual(false);
      renderOptions();
    },
  };
}
