// Settings for the person who runs NoteSaathi (not for users).
//
// Reports and feedback go to a Google Form, so they arrive without the user leaving the app
// (a Google Play rule for apps that make content with AI).
//   reportForm:  the form's address ending in /formResponse
//   reportField: the name of its one long-answer question, like entry.123456789
// Without a form, the user's email app opens with the report addressed to supportEmail.
export const CONFIG = {
  reportForm: 'https://docs.google.com/forms/d/e/1FAIpQLSe7KulZDoanCFaubQK3PEoEDD0IqLJO2qZ37R0uPNfwMYMM-A/formResponse',
  reportField: 'entry.1954026345',
  supportEmail: '',
  version: '1.1',
};
