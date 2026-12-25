
# https://github.com/badeball/cypress-cucumber-preprocessor/issues/1383

@only(>=16.7.0)
Feature: sharding
  Scenario: sharding
    Given additional preprocessor configuration
      """
      {
        "json": {
          "enabled": true
        }
      }
      """
    And a file named "cypress/e2e/a.feature" with:
      """
      Feature: a feature
        Scenario: a scenario
          Given a step
      """
    And a file named "cypress/e2e/b.feature" with:
      """
      Feature: another feature
        Scenario: another scenario
          Given a step
      """
    And a file named "cypress/support/step_definitions/steps.js" with:
      """
      import { Given } from "@badeball/cypress-cucumber-preprocessor";
      Given("a step", function() {
        // Long enough that the first worker can't finish both specs on its own.
        cy.wait(1000);
      });
      """
    When I run cypress with "--workers 2"
    Then it passes
