import { bimSenses, resolveBimQuery, sentenceTerms } from './bim-terms.js';

export function captionChoices(index, text, catalog = bimSenses, released = []) {
  return sentenceTerms(text, catalog).map(term => ({ ...term,
    result: resolveBimQuery({ index, catalog, term: term.text, released }),
  }));
}

export function unavailableCaptionSign(result) {
  return result.reason === 'ambiguous' ? 'Choose the meaning in this caption.' : 'No BIM sign available for this term yet.';
}

export function renderBimCaption(source, meanings, text, index, onSelect, catalog = bimSenses, released = []) {
  const choices = captionChoices(index, text, catalog, released);
  const content = document.createDocumentFragment();
  let end = 0;
  let selected;

  function select(choice) {
    selected?.button.setAttribute('aria-pressed', 'false');
    selected = choice;
    choice.button.setAttribute('aria-pressed', 'true');
    meanings.replaceChildren();
    meanings.hidden = choice.result.reason !== 'ambiguous';
    if (choice.result.reason === 'ambiguous') {
      for (const sense of choice.result.candidates) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = sense.meaning;
        button.setAttribute('aria-pressed', 'false');
        button.onclick = () => {
          meanings.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
          button.setAttribute('aria-pressed', 'true');
          onSelect(choice.text, resolveBimQuery({ index, catalog, term: choice.text, senseId: sense.senseId, released }));
        };
        meanings.append(button);
      }
    }
    onSelect(choice.text, choice.result);
  }

  for (const choice of choices) {
    content.append(text.slice(end, choice.start));
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'bim-caption-term';
    button.textContent = choice.text;
    button.setAttribute('aria-pressed', 'false');
    if (choice.result.motion) button.dataset.available = '';
    choice.button = button;
    button.onclick = () => select(choice);
    content.append(button);
    end = choice.end;
  }
  content.append(text.slice(end));
  source.replaceChildren(content);
  source.scrollTop = 0;
  meanings.replaceChildren();
  meanings.hidden = true;
  return { choices, select };
}
