import { createContext, useContext } from 'react'

export const RoutineStorage = createContext(null)

export function useRoutineStorage() {
  return useContext(RoutineStorage)
}
