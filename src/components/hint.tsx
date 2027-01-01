'use client'

import { AnimatePresence, motion } from 'motion/react'
import { cn } from '@/lib/utils'

// Every hint blurs and fades: the old one out, then the new one in. An empty text hides it.
export default function Hint({ text, className, role = 'status' }: { text: string; className?: string; role?: 'status' | 'alert' }) {
  return (
    <div role={role} className={cn('min-h-5 text-[13px] text-[#868593]', className)}>
      <AnimatePresence mode="wait">
        {text && (
          <motion.span
            key={text}
            className="block"
            initial={{ opacity: 0, y: 6, filter: 'blur(8px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -6, filter: 'blur(8px)' }}
            transition={{ duration: 0.35, ease: [0.32, 0.72, 0, 1] }}
          >
            {text}
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  )
}
