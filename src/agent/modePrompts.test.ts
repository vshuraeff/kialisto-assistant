import { expect, test } from 'bun:test';
import { modePrompts } from './modePrompts';

test.each(Object.entries(modePrompts))('the prompt of %s says when to ask and when to act', (_, prompt) => {
  expect(prompt).toContain(
    'Take the target from what the user said or picked with @ first, then from the target the user last confirmed, and then from the page'
  );
  expect(prompt).toContain('Find facts with the read tools instead of asking for them.');
  expect(prompt).toContain('When the request is clear or a sensible default exists, act');
  // the rules for asking apply only to what the user's words, the confirmed target and the page leave open
  expect(prompt).toContain(
    "Ask with ask_user only when, after the user's words, the confirmed target and the page, the plausible alternatives would still change the result materially"
  );
  expect(prompt).toContain('and none of these picks one, ask rather than pick one yourself');
  expect(prompt).toContain('When the target of a change is still unclear, ask about the target.');
  // a recommendation is for free choices: questions about things in Grafana offer what the read tools returned
  expect(prompt).toContain('For a free choice, give real options with the recommended one first.');
  expect(prompt).toContain('do not ask again what the user already answered clearly');
  expect(prompt).toContain('Do not ask for permission: the application asks the user to approve each change.');
  // weaker models leave the look of a panel to the defaults unless they hear that it matters
  expect(prompt).toContain('Make each panel ready for a dashboard in the same call');
  // query tools take no value texts, overrides or links, so the prompt sends the model to the dashboard for them
  expect(prompt).toContain('value texts, overrides and links are set there');
  // recent models follow emphatic words too far, so the rules stay plain
  expect(prompt).not.toMatch(/\b(MUST|NEVER|ALWAYS|IMPORTANT|CRITICAL)\b/);
});
