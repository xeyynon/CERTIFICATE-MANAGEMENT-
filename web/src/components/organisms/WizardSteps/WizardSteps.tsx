import { STEP_TITLES, type WizardStep } from '../../../lib/wizard';
import { Icon } from '../../atoms/Icon/Icon';
import './WizardSteps.css';

type Props = { current: WizardStep; furthest: WizardStep; onGo: (s: WizardStep) => void; locked: boolean };

/** "Step 2 of 4" in words and a list of steps; steps not yet open are disabled and say why. */
export function WizardSteps({ current, furthest, onGo, locked }: Props) {
  const steps = [1, 2, 3, 4] as const;
  return (
    <nav className="steps" aria-label="Issue steps">
      <p className="steps__count" id="step-title" tabIndex={-1}>
        Step {current} of 4: <strong>{STEP_TITLES[current]}</strong>
      </p>
      <ol className="steps__list">
        {steps.map((s) => {
          // After the recipients were accepted (a draft run exists), steps 1-2 are fixed; step 3 then
          // shows the checked list (who doesn't meet the rules), step 4 the review.
          const open = locked ? s >= 3 : s <= furthest;
          return (
            <li key={s}>
              <button
                type="button"
                className="steps__btn"
                aria-current={s === current ? 'step' : undefined}
                disabled={!open}
                title={open ? undefined : locked ? 'Fixed once the list was accepted' : 'Finish the steps before this one first'}
                onClick={() => onGo(s)}
              >
                <span className="steps__num num" aria-hidden="true">
                  {s < furthest || (locked && s < 3) ? <Icon name="check" /> : s}
                </span>
                {STEP_TITLES[s]}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
