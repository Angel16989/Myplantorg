const fetchWithTimeout = async (url, options = {}, timeoutMs = 12000) => {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timeoutId)
  }
}

const getApiBase = () => {
  const explicitBase = import.meta.env.VITE_API_BASE_URL
  if (explicitBase) return explicitBase.replace(/\/$/, '')
  if (import.meta.env.DEV && import.meta.env.VITE_FIREBASE_PROJECT_ID) {
    return `https://us-central1-${import.meta.env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net/api`
  }
  return '/api'
}

const readFileAsDataUrl = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('Unable to read the image file.'))
    reader.readAsDataURL(file)
  })

const loadImage = (dataUrl) =>
  new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('Unable to load the image preview.'))
    image.src = dataUrl
  })

const resizeDataUrl = async (dataUrl, maxSize = 900, quality = 0.85) => {
  const image = await loadImage(dataUrl)
  const maxDim = Math.max(image.width, image.height)
  if (maxDim <= maxSize) {
    return dataUrl
  }

  const scale = maxSize / maxDim
  const width = Math.round(image.width * scale)
  const height = Math.round(image.height * scale)

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0, width, height)

  return canvas.toDataURL('image/jpeg', quality)
}

export const preparePlantImage = async (file) => {
  const dataUrl = await readFileAsDataUrl(file)
  const resized = await resizeDataUrl(dataUrl, 900, 0.85)
  const isJpeg = resized.startsWith('data:image/jpeg')
  return {
    dataUrl: resized,
    fileName: file?.name || 'plant.jpg',
    mimeType: isJpeg ? 'image/jpeg' : file?.type || 'image/jpeg',
  }
}

export const sendBetaChat = async (messages) => {
  const apiBase = getApiBase()
  const response = await fetchWithTimeout(
    `${apiBase}/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
    },
    15000,
  )

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(errorText || 'Chat request failed.')
  }

  const data = await response.json()
  if (!data?.reply) {
    throw new Error('No reply returned from chat.')
  }
  return data.reply
}

export const identifyPlantFromPhoto = async ({
  dataUrl,
  fileName,
  mimeType,
  organ = 'leaf',
  plantnetKey,
}) => {
  const apiBase = getApiBase()
  const response = await fetchWithTimeout(
    `${apiBase}/plantnet`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: dataUrl,
        fileName,
        mimeType,
        organ,
        plantnetKey,
      }),
    },
    20000,
  )

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(errorText || 'PlantNet request failed.')
  }

  const data = await response.json()
  return data
}

export const analyzePlantHealth = async ({ dataUrl, mimeType, plantName }) => {
  const apiBase = getApiBase()
  const response = await fetchWithTimeout(
    `${apiBase}/plant-health`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: dataUrl,
        mimeType,
        plantName,
      }),
    },
    20000,
  )

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(errorText || 'Plant health request failed.')
  }

  const data = await response.json()
  if (!data?.analysis) {
    throw new Error('No analysis returned.')
  }
  return data.analysis
}
