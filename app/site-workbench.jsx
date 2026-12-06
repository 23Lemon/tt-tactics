'use client'

import { useMemo } from 'react'
import RallyWorkbench from './rally/rally-workbench.jsx'
import { createDraftStorage } from './rally/draft-storage.mjs'
import { clearDraftAfterSignIn, readDraftAfterSignIn, rememberDraftForSignIn } from './rally/sign-in-draft.mjs'
import * as routines from './site-routine-storage.mjs'

export default function SiteWorkbench({ signedIn, signInHref, draftScope }) {
  const draftStore = useMemo(() => createDraftStorage(() => window.localStorage, () => draftScope), [draftScope])
  const signIn = useMemo(() => ({
    signedIn,
    href: signInHref,
    rememberDraft: draft => rememberDraftForSignIn(window.sessionStorage, draft),
    readDraft: drafts => readDraftAfterSignIn(window.sessionStorage, drafts),
    clearDraft: () => clearDraftAfterSignIn(window.sessionStorage),
  }), [signedIn, signInHref])
  return <RallyWorkbench routines={routines} draftStore={draftStore} signIn={signIn}/>
}
