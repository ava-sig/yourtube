(() => {
        const triggerSelector = '.ad-info-trigger[data-info-tooltip]';
        let activeTrigger = null;
        let pinned = false;
        let closeTimer = 0;
        const tooltip = document.createElement('div');
        tooltip.className = 'ad-info-tooltip';
        tooltip.id = 'yourtube-ad-info-tooltip';
        tooltip.setAttribute('role', 'tooltip');
        tooltip.hidden = true;
        document.body.append(tooltip);

        function positionTooltip() {
          if (!activeTrigger?.isConnected || tooltip.hidden) return;
          const triggerRect = activeTrigger.getBoundingClientRect();
          tooltip.style.left = '0px';
          tooltip.style.top = '0px';
          const tooltipRect = tooltip.getBoundingClientRect();
          const margin = 14;
          const left = Math.max(margin, Math.min(triggerRect.left + triggerRect.width / 2 - tooltipRect.width / 2, window.innerWidth - tooltipRect.width - margin));
          const roomBelow = window.innerHeight - triggerRect.bottom;
          const top = roomBelow >= tooltipRect.height + 14 || triggerRect.top < tooltipRect.height + 20
            ? Math.min(window.innerHeight - tooltipRect.height - margin, triggerRect.bottom + 12)
            : Math.max(margin, triggerRect.top - tooltipRect.height - 12);
          tooltip.style.left = `${left}px`;
          tooltip.style.top = `${top}px`;
        }

        function show(trigger, shouldPin = false) {
          window.clearTimeout(closeTimer);
          if (activeTrigger && activeTrigger !== trigger) activeTrigger.setAttribute('aria-expanded', 'false');
          activeTrigger = trigger;
          pinned = shouldPin;
          const heading = document.createElement('strong');
          heading.textContent = trigger.dataset.tooltipTitle || 'About this estimate';
          const copy = document.createElement('span');
          copy.className = 'ad-info-tooltip-details';
          copy.textContent = trigger.dataset.infoTooltip || '';
          const contents = [heading];
          if (trigger.dataset.estimateLower || trigger.dataset.estimateHigher) {
            const estimates = document.createElement('div');
            estimates.className = 'ad-info-estimates';
            const lower = document.createElement('div');
            lower.className = 'ad-info-estimate-line';
            lower.textContent = `On the lower end ~ ${trigger.dataset.estimateLower || '0s'}`;
            const higher = document.createElement('div');
            higher.className = 'ad-info-estimate-line ad-info-estimate-line-high';
            higher.textContent = `On the higher end ~${trigger.dataset.estimateHigher || '0s'} unskippable ads.`;
            estimates.replaceChildren(lower, higher);
            contents.push(estimates);
          }
          contents.push(copy);
          tooltip.replaceChildren(...contents);
          tooltip.hidden = false;
          trigger.setAttribute('aria-describedby', tooltip.id);
          trigger.setAttribute('aria-expanded', 'true');
          positionTooltip();
          requestAnimationFrame(() => tooltip.classList.add('is-visible'));
        }

        function hide() {
          window.clearTimeout(closeTimer);
          if (activeTrigger) {
            activeTrigger.setAttribute('aria-expanded', 'false');
            activeTrigger.removeAttribute('aria-describedby');
          }
          activeTrigger = null;
          pinned = false;
          tooltip.classList.remove('is-visible');
          window.setTimeout(() => { if (!activeTrigger) tooltip.hidden = true; }, 170);
        }

        function scheduleHide() {
          if (pinned) return;
          window.clearTimeout(closeTimer);
          closeTimer = window.setTimeout(hide, 140);
        }

        document.addEventListener('pointerover', event => {
          const trigger = event.target.closest?.(triggerSelector);
          if (trigger) show(trigger);
        });
        document.addEventListener('pointerout', event => {
          if (!activeTrigger) return;
          if (activeTrigger.contains(event.target) && !activeTrigger.contains(event.relatedTarget) && !tooltip.contains(event.relatedTarget)) scheduleHide();
          else if (tooltip.contains(event.target) && !tooltip.contains(event.relatedTarget) && !activeTrigger.contains(event.relatedTarget)) scheduleHide();
        });
        document.addEventListener('focusin', event => {
          const trigger = event.target.closest?.(triggerSelector);
          if (trigger) show(trigger);
        });
        document.addEventListener('focusout', event => {
          if (activeTrigger?.contains(event.target) && !activeTrigger.contains(event.relatedTarget)) scheduleHide();
        });
        document.addEventListener('click', event => {
          const trigger = event.target.closest?.(triggerSelector);
          if (trigger) {
            if (activeTrigger === trigger && pinned) hide();
            else show(trigger, true);
            return;
          }
          if (!tooltip.contains(event.target)) hide();
        }, true);
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape' && activeTrigger) {
            const trigger = activeTrigger;
            hide();
            trigger.focus();
          }
        });
        tooltip.addEventListener('pointerenter', () => window.clearTimeout(closeTimer));
        tooltip.addEventListener('pointerleave', scheduleHide);
        window.addEventListener('scroll', positionTooltip, true);
        window.addEventListener('resize', positionTooltip);
      })();
