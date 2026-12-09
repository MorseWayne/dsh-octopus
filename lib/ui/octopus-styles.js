export const workbenchStyles = `
.oct-workbench,
.oct-launch {
  --oct-bg: var(--dsw-alias-bg-base, Canvas);
  --oct-line: var(
    --dsw-alias-border-secondary,
    color-mix(in srgb, currentColor 17%, transparent)
  );
  --oct-accent: var(--dsw-alias-brand-primary, #356caa);
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--oct-bg);
  font: inherit;
}
.oct-workbench {
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  padding-top: var(--dsh-frame-top-clearance, 0px);
  padding-left: var(--dsh-frame-leading-clearance, 0px);
  container-type: inline-size;
}
.oct-launch {
  padding: 18px;
  border: 1px solid var(--oct-line);
  border-radius: 12px;
}
.oct-launch nav,
.oct-tabs,
.oct-filters,
.oct-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.oct-bar {
  justify-content: space-between;
  padding: 16px 20px 8px;
}
.oct-bar h1 {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
  font-size: 21px;
  letter-spacing: -0.03em;
}
.oct-bar svg {
  width: 24px;
  height: 24px;
  color: var(--oct-accent);
}
.oct-tabs {
  border-bottom: 1px solid var(--oct-line);
  padding: 0 16px;
  gap: 4px;
}
.oct-tabs button,
.oct-bar button,
.oct-filters button,
.oct-launch button,
.oct-form button {
  font: inherit;
  color: inherit;
  padding: 6px 10px;
  cursor: pointer;
  border: 1px solid var(--oct-line);
  border-radius: 6px;
  background: transparent;
}
.oct-tabs button {
  border: 0;
  border-radius: 0;
  border-bottom: 2px solid transparent;
  padding: 10px;
}
.oct-tabs button[aria-current] {
  border-color: var(--oct-accent);
  font-weight: 600;
}
.oct-workbench h2,
.oct-launch h2 {
  font-size: 20px;
  margin: 0 0 12px;
}
.oct-workbench h3 {
  font-size: 15px;
  margin: 8px 0;
}
.oct-tasks,
.oct-session {
  min-height: 0;
  min-width: 0;
  display: grid;
  flex: 1;
}
.oct-tasks {
  grid-template-columns: minmax(218px, 24%) minmax(0, 1fr);
}
.oct-session {
  grid-template-columns: minmax(0, 1.35fr) minmax(240px, 1fr);
}
.oct-control {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.oct-control header,
.oct-inspector,
.oct-rail,
.oct-page {
  padding: 16px;
}
.oct-control header {
  border-bottom: 1px solid var(--oct-line);
}
.oct-control header p {
  margin: 4px 0;
  overflow-wrap: anywhere;
}
.oct-control .dtr-sv {
  flex: 1;
  min-height: 0;
  height: auto;
}
.oct-rail,
.oct-inspector,
.oct-page {
  min-width: 0;
  overflow: auto;
}
.oct-rail {
  border-right: 1px solid var(--oct-line);
}
.oct-inspector {
  border-left: 1px solid var(--oct-line);
}
.oct-page {
  flex: 1;
}
.oct-page > .oct-form {
  margin-bottom: 24px;
  border-bottom: 1px solid var(--oct-line);
  padding-bottom: 16px;
}
.oct-page .oct-form fieldset {
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  align-items: end;
}
.oct-form fieldset,
.oct-form details[open] {
  display: grid;
  gap: 9px;
}
.oct-form fieldset {
  border: 0;
  padding: 8px 0;
  margin: 0;
  min-width: 0;
}
.oct-form label {
  display: grid;
  gap: 4px;
  font-size: 13px;
}
.oct-form label:has(input[type="checkbox"]) {
  display: flex;
  align-items: center;
}
.oct-form input:not([type="checkbox"]),
.oct-form textarea,
.oct-form select {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  font: inherit;
  color: inherit;
  border: 1px solid var(--oct-line);
  border-radius: 6px;
  background: var(--oct-bg);
  padding: 6px;
}
.oct-form textarea {
  resize: vertical;
}
.oct-form .oct-primary {
  background: var(--oct-accent);
  color: white;
}
.oct-form button:disabled {
  opacity: 0.6;
  cursor: wait;
}
.oct-workbench summary,
.oct-launch summary {
  cursor: pointer;
  padding: 6px 0;
}
.oct-rail > details > summary {
  font-size: 16px;
  font-weight: 600;
}
.oct-launch details {
  margin-top: 12px;
}
.oct-filters {
  gap: 2px;
}
.oct-filters button {
  font-size: 13px;
  border-color: transparent;
}
.oct-filters [aria-pressed="true"],
.oct-run[aria-pressed="true"] {
  background: color-mix(in srgb, var(--oct-accent) 11%, transparent);
}
.oct-run {
  font: inherit;
  background: none;
  border: 0;
  border-top: 1px solid var(--oct-line);
  width: 100%;
  text-align: start;
  color: inherit;
  display: grid;
  gap: 5px;
  padding: 12px 8px;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.oct-run small[data-live="true"] {
  color: var(--oct-accent);
}
.oct-run code {
  font-size: 12px;
}
.oct-empty {
  margin: auto;
  padding: 20px;
}
.oct-inspector .dtr-sv-diff-panel {
  max-height: none;
}
.oct-inspector .dtr-sv-diff-code {
  font-size: 13px;
}
.oct-workbench [role="alert"] {
  color: var(--dsw-alias-label-danger, indianred);
}
@container (max-width:960px) {
  .oct-session {
    display: flex;
    flex-direction: column;
    overflow: auto;
  }
  .oct-control {
    flex: 1;
    min-height: 420px;
  }
  .oct-inspector {
    flex: none;
    border-left: 0;
    border-top: 1px solid var(--oct-line);
    max-height: 55vh;
  }
}
@container (max-width:620px) {
  .oct-tasks {
    display: flex;
    flex-direction: column;
    overflow: auto;
  }
  .oct-rail {
    max-height: 46%;
    flex: none;
    border-right: 0;
    border-bottom: 1px solid var(--oct-line);
  }
  .oct-tabs {
    padding-inline: 4px;
  }
  .oct-tabs button {
    padding: 7px 5px;
  }
  .oct-bar {
    padding: 10px;
  }
  .oct-session {
    min-height: 220px;
  }
}
`;
//# sourceMappingURL=octopus-styles.js.map