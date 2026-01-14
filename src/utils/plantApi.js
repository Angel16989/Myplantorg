export const getFallbackCareGuide = () =>
  `Light: Bright, indirect light\nWater: Weekly; check top soil moisture\nHumidity: Medium to high\nTemperature: 18-27C\nFertilizer: Monthly during the growing season`

const fallbackImage = (plantName) => ({
  imageUrl: '/plant-placeholder.svg',
  imageAlt: `${plantName} plant`,
  photographer: 'PlantCarePal',
  photographerUrl: '',
  sourceUrl: '',
  source: 'placeholder',
})

const fetchWithTimeout = async (url, options = {}, timeoutMs = 6000) => {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timeoutId)
  }
}

const detailOrder = [
  'Light',
  'Water',
  'Humidity',
  'Temperature',
  'Soil',
  'Fertilizer',
  'Pruning',
  'Repotting',
  'Propagation',
  'Growth',
  'Common issues',
  'Pet safety',
]

const normalizeSections = (sections) => {
  if (!sections) return []
  const normalized = []

  if (Array.isArray(sections)) {
    sections.forEach((section) => {
      const label = String(section?.label || section?.title || '').trim()
      const value = String(section?.value || section?.detail || '').trim()
      if (label && value) {
        normalized.push({ label, value })
      }
    })
  } else if (typeof sections === 'object') {
    Object.entries(sections).forEach(([label, value]) => {
      const cleanLabel = String(label).trim()
      const cleanValue = String(value).trim()
      if (cleanLabel && cleanValue) {
        normalized.push({ label: cleanLabel, value: cleanValue })
      }
    })
  }

  const orderMap = new Map(
    detailOrder.map((label, index) => [label.toLowerCase(), index]),
  )

  return normalized.sort((a, b) => {
    const aIndex =
      orderMap.get(String(a.label).toLowerCase()) ?? Number.MAX_SAFE_INTEGER
    const bIndex =
      orderMap.get(String(b.label).toLowerCase()) ?? Number.MAX_SAFE_INTEGER
    return aIndex - bIndex
  })
}

const normalizeLocalNames = (localNames) => {
  const normalized = []

  const addEntry = (entry = {}) => {
    const language = String(entry.language || entry.lang || '').trim()
    const name = String(entry.name || entry.value || '').trim()
    const region = String(entry.region || entry.country || '').trim()
    const transliteration = String(
      entry.transliteration || entry.translit || entry.romanized || '',
    ).trim()
    if (!language || !name) return
    normalized.push({
      language,
      name,
      region,
      transliteration,
    })
  }

  if (Array.isArray(localNames)) {
    localNames.forEach((entry) => {
      if (!entry) return
      if (typeof entry === 'string') {
        const [labelPart, ...rest] = entry.split(':')
        const language = String(labelPart || '').trim()
        const name = rest.join(':').trim()
        if (language && name) {
          normalized.push({ language, name, region: '', transliteration: '' })
        }
        return
      }
      if (typeof entry === 'object') {
        addEntry(entry)
      }
    })
  } else if (localNames && typeof localNames === 'object') {
    Object.entries(localNames).forEach(([language, name]) => {
      const cleanLanguage = String(language || '').trim()
      const cleanName = String(name || '').trim()
      if (cleanLanguage && cleanName) {
        normalized.push({
          language: cleanLanguage,
          name: cleanName,
          region: '',
          transliteration: '',
        })
      }
    })
  }

  const seen = new Set()
  return normalized.filter((entry) => {
    const key = `${entry.language.toLowerCase()}|${entry.name}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const normalizeDetails = (payload, plantName) => {
  if (!payload || typeof payload !== 'object') return null
  const rawIsPlant =
    typeof payload.isPlant === 'boolean'
      ? payload.isPlant
      : typeof payload.is_plant === 'boolean'
        ? payload.is_plant
        : true
  const overviewText =
    typeof payload.overview === 'string' && payload.overview.trim()
      ? payload.overview.trim()
      : rawIsPlant === false
        ? `${plantName} does not appear to be a plant.`
        : `Care details for ${plantName}.`
  const overview = overviewText
  const sections = normalizeSections(
    payload.sections || payload.care || payload.details,
  )
  const tips = Array.isArray(payload.tips)
    ? payload.tips.map((tip) => String(tip).trim()).filter(Boolean)
    : []
  const localNames = normalizeLocalNames(
    payload.localNames || payload.local_names || payload.aliases,
  )
  const confidence =
    typeof payload.confidence === 'number'
      ? Math.max(0, Math.min(1, payload.confidence))
      : typeof payload.confidence_score === 'number'
        ? Math.max(0, Math.min(1, payload.confidence_score))
        : null

  if (!sections.length && !localNames.length && rawIsPlant !== false) return null

  return {
    overview,
    sections,
    tips,
    localNames,
    isPlant: rawIsPlant,
    confidence,
  }
}

const parseJsonFromText = (text) => {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch (error) {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start !== -1 && end !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1))
      } catch (innerError) {
        return null
      }
    }
  }
  return null
}

const getApiBase = () => {
  const explicitBase = import.meta.env.VITE_API_BASE_URL
  if (explicitBase) return explicitBase.replace(/\/$/, '')
  if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_PROJECT_ID) {
    return `https://us-central1-${import.meta.env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net/api`
  }
  return '/api'
}

export const fetchCareGuide = async (plantName) => {
  const apiBase = getApiBase()

  try {
    const response = await fetchWithTimeout(
      `${apiBase}/openai`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          plantName,
          type: 'summary',
        }),
      },
      8000,
    )

    if (!response.ok) {
      return getFallbackCareGuide()
    }

    const data = await response.json()
    const content = data?.content?.trim()
    return content || getFallbackCareGuide()
  } catch (error) {
    return getFallbackCareGuide()
  }
}

export const fetchDetailedCare = async (plantName) => {
  const apiBase = getApiBase()

  try {
    const response = await fetchWithTimeout(
      `${apiBase}/openai`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          plantName,
          type: 'detail',
        }),
      },
      20000,
    )

    if (!response.ok) {
      return null
    }

    const data = await response.json()
    const content = data?.details?.trim()
    const parsed = parseJsonFromText(content)
    return normalizeDetails(parsed, plantName)
  } catch (error) {
    return null
  }
}

const fetchUnsplashCandidate = async (plantName) => {
  const apiBase = getApiBase()
  const url = new URL(`${apiBase}/unsplash`)
  url.searchParams.set('query', `${plantName} plant`)
  url.searchParams.set('plantName', plantName)
  try {
    const response = await fetchWithTimeout(url.toString(), {}, 8000)
    if (!response.ok) {
      return null
    }

    const data = await response.json()
    if (!data?.imageUrl) {
      return null
    }

    return {
      imageUrl: data.imageUrl,
      imageAlt: data.imageAlt || `${plantName} plant`,
      photographer: data.photographer || '',
      photographerUrl: data.photographerUrl || '',
      sourceUrl: data.sourceUrl || '',
      source: 'unsplash',
    }
  } catch (error) {
    return null
  }
}

const fetchGeneratedImage = async (plantName) => {
  const apiBase = getApiBase()
  try {
    const response = await fetchWithTimeout(
      `${apiBase}/openai-image`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ plantName }),
      },
      15000,
    )
    if (!response.ok) {
      return null
    }

    const data = await response.json()
    if (!data?.imageUrl) {
      return null
    }

    return {
      imageUrl: data.imageUrl,
      imageAlt: data.imageAlt || `${plantName} plant`,
      photographer: '',
      photographerUrl: '',
      sourceUrl: '',
      source: 'openai',
    }
  } catch (error) {
    return null
  }
}

export const fetchUnsplashImage = async (plantName) => {
  const unsplashImage = await fetchUnsplashCandidate(plantName)
  if (unsplashImage) {
    return unsplashImage
  }

  const generatedImage = await fetchGeneratedImage(plantName)
  if (generatedImage) {
    return generatedImage
  }

  return fallbackImage(plantName)
}
