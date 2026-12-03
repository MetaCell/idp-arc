# MAABCD Platform — legal texts (DRAFT)

Draft legal texts for the MAABCD Platform website, behind the footer's **Legal** link.
They must be reviewed by counsel at the consortium institutions before publication.

Every text in `[CAPITALS IN SQUARE BRACKETS]` is a placeholder to fill before publishing.
Find them all with:

```bash
grep -n "\[[A-Z][A-Z0-9 ,/.():–-]*\]" legal/*.md
```

| File | Content |
| --- | --- |
| [legal-notice.md](legal-notice.md) | Operator, consortium, funding, contact, copyright |
| [terms-of-use.md](terms-of-use.md) | Terms of Use |
| [privacy-policy.md](privacy-policy.md) | Privacy Policy |
| [cookie-policy.md](cookie-policy.md) | Cookie Policy |
| [data-use-policy.md](data-use-policy.md) | Data Use and Citation Policy |
| [ui-texts.md](ui-texts.md) | Short texts for footer, login dialog, upload dialog, protocols page |

## What the drafts assume about the platform

- The site is a static front end. It runs no analytics, advertising or tracking scripts and sets no
  cookies of its own; it uses browser session storage only to keep sign-in state.
- Sign-in goes through two third-party services: Open Source Brain (OSB, Keycloak accounts) and
  EMBER-DANDI (the EMBER archive). Each has its own terms and privacy policy.
- Uploaded data goes to the researcher's own EMBER-DANDI dandiset and, in addition, a copy goes to
  the protocol's public MAABCD aggregate dandiset, licensed CC BY 4.0. Analysis then runs in the
  researcher's OSB workspace.
- Data on the platform is non-human (rodent) behavioral data. The Terms forbid uploading
  human-subject data.
- The consortium is the Adversity and Resilience Consortium (UC Berkeley, Emory University,
  UC Santa Cruz, UCL), supported by an NIH BRAIN Initiative BBQS R34 award.

## Open questions for the consortium

- [ ] Which consortium institution is the legal operator and data controller
      (`[OPERATING INSTITUTION LEGAL NAME]`)? The drafts make the Consortium the owner of the
      platform and its content. MetaCell is named only as hosting provider (Privacy Policy, section 3),
      acting on the Consortium's instructions, which needs a data processing agreement between them.
- [ ] Contact email for legal and privacy requests, and postal address of the operator.
- [ ] Award number for the BBQS R34 and the exact acknowledgement wording NIH requires.
- [ ] Governing law and venue (drafts propose the State of California, USA).
- [ ] Is the copy into the public CC BY 4.0 aggregate dandiset automatic? If so, the upload dialog
      needs an explicit consent checkbox (wording in [ui-texts.md](ui-texts.md)).
- [ ] Naming: the site says both "MAABCD Platform" and "ARC Platform", and "Modeling" vs "Model"
      Adolescent Adversity. Pick one.
- [ ] Does UCL's involvement mean UK GDPR applies to the platform itself, or only to UCL's own
      processing? The drafts cover EU/UK users either way.
