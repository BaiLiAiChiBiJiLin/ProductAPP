import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import ImageEditPage from './ImageEditPage'
import '../../index.css'

createRoot(document.getElementById('root')!).render(<StrictMode><ImageEditPage /></StrictMode>)
