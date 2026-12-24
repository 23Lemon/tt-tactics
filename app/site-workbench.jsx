'use client'

import { useMemo } from 'react'
import RallyWorkbench from './rally/rally-workbench.jsx'
import { createDraftStorage } from './rally/draft-storage.mjs'
import { clearDraftAfterSignIn, readDraftAfterSignIn, rememberDraftForSignIn } from './rally/sign-in-draft.mjs'
import { createDefaultNotebookPreference, resolveSiteStartupScope } from './rally/startup-preference.mjs'
import * as routines from './site-routine-storage.mjs'

export default function SiteWorkbench({ signedIn, signInHref, draftScope }) {
  const draftStore = useMemo(() => createDraftStorage(() => window.localStorage, () => draftScope), [draftScope])
  const startupPreference = useMemo(
    () => createDefaultNotebookPreference(() => window.localStorage, () => resolveSiteStartupScope(draftScope, signedIn)),
    [draftScope, signedIn],
  )
  const signIn = useMemo(() => ({
    signedIn,
    href: signInHref,
    rememberDraft: draft => rememberDraftForSignIn(window.sessionStorage, draft),
    readDraft: drafts => readDraftAfterSignIn(window.sessionStorage, drafts),
    clearDraft: () => clearDraftAfterSignIn(window.sessionStorage),
  }), [signedIn, signInHref])
  return <RallyWorkbench routines={routines} draftStore={draftStore} startupPreference={startupPreference} signIn={signIn}/>
}
