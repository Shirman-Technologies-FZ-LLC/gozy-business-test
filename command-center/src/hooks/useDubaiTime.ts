import { useEffect, useState } from 'react'

function getDubaiTime() {
  return new Date().toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Dubai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function getDubaiDate() {
  return new Date().toLocaleDateString('en-GB', {
    timeZone: 'Asia/Dubai',
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })
}

export function useDubaiTime() {
  const [time, setTime] = useState(getDubaiTime())
  const [date, setDate] = useState(getDubaiDate())

  useEffect(() => {
    const interval = setInterval(() => {
      setTime(getDubaiTime())
      setDate(getDubaiDate())
    }, 1000)
    return () => clearInterval(interval)
  }, [])

  return { time, date }
}

export function formatDubaiTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Dubai',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatDubaiDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-GB', {
    timeZone: 'Asia/Dubai',
    day: '2-digit',
    month: 'short',
  })
}

export function timeAgo(iso: string) {
  const diffMs = Date.now() - new Date(iso).getTime()
  const mins   = Math.floor(diffMs / 60000)
  if (mins < 1)  return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24)  return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}
