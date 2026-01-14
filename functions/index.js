const functions = require('firebase-functions')
const admin = require('firebase-admin')
const cors = require('cors')
const express = require('express')
const { Blob } = require('buffer')

admin.initializeApp()

const app = express()
app.use(cors({ origin: true }))
app.use(express.json({ limit: '6mb' }))

const getConfig = () => functions.config() || {}

const getOpenAiConfig = () => {
  const config = getConfig().openai || {}
  return {
    key: config.key || '',
    baseUrl: config.base_url || 'https://api.openai.com/v1',
    model: config.model || 'gpt-4o',
    detailModel: config.detail_model || config.model || 'gpt-4o',
    imageModel: config.image_model || 'gpt-image-1',
  }
}

const getUnsplashConfig = () => {
  const config = getConfig().unsplash || {}
  return {
    key: config.key || '',
  }
}

const getPlantNetConfig = () => {
  const config = getConfig().plantnet || {}
  return {
    key: config.key || '',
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

const normalizeText = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

const tokenize = (value) =>
  normalizeText(value)
    .split(' ')
    .map((token) => token.trim())
    .filter((token) => token.length > 1)

const STOP_WORDS = new Set([
  'plant',
  'plants',
  'tree',
  'trees',
  'flower',
  'flowers',
  'houseplant',
  'houseplants',
  'indoor',
  'outdoor',
  'potted',
  'pot',
  'leaf',
  'leaves',
  'foliage',
  'garden',
  'the',
  'and',
  'with',
  'for',
  'of',
  'in',
  'on',
  'at',
  'to',
])

const NEGATIVE_WEIGHTS = {
  bowl: 4,
  plate: 4,
  dish: 4,
  kitchen: 3,
  food: 3,
  salad: 3,
  smoothie: 3,
  dessert: 3,
  fruit: 2,
  mushroom: 4,
  avocado: 3,
  sliced: 2,
  slice: 2,
}

const getAliasTokens = (plantName) => {
  const name = normalizeText(plantName)
  const aliases = []

  if (name.includes('devil')) {
    aliases.push('pothos', 'epipremnum', 'aureum', 'ivy')
  }

  if (name.includes('money plant')) {
    aliases.push('pothos', 'epipremnum', 'aureum')
  }

  if (name.includes('mango')) {
    aliases.push('mango', 'mangifera')
  }

  return aliases
}

const buildKeywordSet = (plantName) => {
  const tokens = tokenize(plantName).filter((token) => !STOP_WORDS.has(token))
  const aliases = getAliasTokens(plantName)
  const keywords = new Set([...tokens, ...aliases])
  return { keywords }
}

const buildResultText = (result) => {
  const parts = [
    result?.alt_description,
    result?.description,
    Array.isArray(result?.tags)
      ? result.tags.map((tag) => tag?.title).filter(Boolean).join(' ')
      : '',
  ]
  return parts.join(' ')
}

const PLANT_TOKENS = [
  'plant',
  'tree',
  'leaf',
  'leaves',
  'foliage',
  'potted',
  'houseplant',
]

const scoreUnsplashResult = (result, keywords) => {
  const tokens = new Set(tokenize(buildResultText(result)))
  let score = 0
  let matchCount = 0
  let hasNegative = false
  let hasPlantToken = false

  keywords.forEach((keyword) => {
    if (tokens.has(keyword)) {
      score += 3
      matchCount += 1
    }
  })

  PLANT_TOKENS.forEach((token) => {
    if (tokens.has(token)) {
      score += 1
      hasPlantToken = true
    }
  })

  Object.entries(NEGATIVE_WEIGHTS).forEach(([token, weight]) => {
    if (tokens.has(token) && !keywords.has(token)) {
      score -= weight
      hasNegative = true
    }
  })

  return { score, matchCount, hasNegative, hasPlantToken }
}

const pickBestUnsplashResult = (results, plantName) => {
  if (!Array.isArray(results) || results.length === 0) return null

  const { keywords } = buildKeywordSet(plantName || '')
  if (!keywords.size) {
    return results
      .slice()
      .sort((a, b) => (b?.likes || 0) - (a?.likes || 0))[0]
  }

  const scored = results.map((result) => {
    const { score, matchCount } = scoreUnsplashResult(result, keywords)
    return { result, score, matchCount }
  })

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return (b.result?.likes || 0) - (a.result?.likes || 0)
  })

  const best = scored[0]
  if (!best) {
    return null
  }

  if (best.matchCount === 0) {
    if (best.hasNegative || !best.hasPlantToken) {
      return null
    }
  }

  if (best.score < 1) {
    return null
  }

  return best.result
}

app.get('/health', (req, res) => {
  res.json({ ok: true, timestamp: Date.now() })
})

app.post('/openai', async (req, res) => {
  const plantName = String(req.body?.plantName || '').trim()
  const type = String(req.body?.type || 'summary').trim()

  if (!plantName) {
    return res.status(400).json({ error: 'plantName is required.' })
  }

  const { key, baseUrl, model, detailModel } = getOpenAiConfig()
  if (!key) {
    return res.status(500).json({ error: 'OpenAI key not configured.' })
  }

  const isDetail = type === 'detail'
  const prompt = isDetail
    ? 'You are a plant care expert. Return JSON only with keys: overview (string), sections (array of {label, value}), tips (array of strings), localNames (array of {language, region, name, transliteration}), isPlant (boolean), confidence (number from 0 to 1). Use labels in this order: Light, Water, Humidity, Temperature, Soil, Fertilizer, Pruning, Repotting, Propagation, Growth, Common issues, Pet safety. Keep each section value 1-2 sentences (max 25 words). tips: 3-5 items. localNames: up to 6 entries when known; if unknown, return an empty array. Prioritize Nepali, Hindi, Arabic, Chinese, French, and Spanish with region noted (e.g., India, Nepal). If the term is not a plant, set isPlant to false, set confidence high when sure, keep sections empty, and give a short overview. Use ASCII for overview/sections/tips/transliteration. localNames.name may be native script.'
    : 'You are a plant care assistant. Reply with exactly 5 short lines in the format "Label: detail". Use labels Light, Water, Humidity, Temperature, Fertilizer. Keep it concise, practical, and ASCII only.'

  const payload = {
    model: isDetail ? detailModel : model,
    temperature: isDetail ? 0.35 : 0.4,
    max_tokens: isDetail ? 950 : 220,
    messages: [
      {
        role: 'system',
        content: prompt,
      },
      {
        role: 'user',
        content: `Create ${isDetail ? 'a detailed care plan' : 'a weekly care guide'} for ${plantName}.`,
      },
    ],
    ...(isDetail ? { response_format: { type: 'json_object' } } : {}),
  }

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      const errorText = await response.text()
      return res
        .status(response.status)
        .json({ error: 'OpenAI request failed.', details: errorText })
    }

    const data = await response.json()
    const content = data?.choices?.[0]?.message?.content?.trim()
    if (!content) {
      return res.status(502).json({ error: 'OpenAI returned no content.' })
    }

    return res.json(isDetail ? { details: content } : { content })
  } catch (error) {
    return res.status(500).json({ error: error?.message || 'OpenAI failed.' })
  }
})

app.post('/chat', async (req, res) => {
  const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : []
  const cleaned = rawMessages
    .map((message) => ({
      role: String(message?.role || '').trim(),
      content: String(message?.content || '').trim().slice(0, 2000),
    }))
    .filter(
      (message) =>
        (message.role === 'user' || message.role === 'assistant') &&
        message.content,
    )

  if (!cleaned.length) {
    return res.status(400).json({ error: 'messages are required.' })
  }

  const { key, baseUrl, model } = getOpenAiConfig()
  if (!key) {
    return res.status(500).json({ error: 'OpenAI key not configured.' })
  }

  const payload = {
    model,
    temperature: 0.55,
    max_tokens: 320,
    messages: [
      {
        role: 'system',
        content:
          'You are PlantCarePal Beta, a concise plant care assistant. Answer with clear steps, keep under 120 words unless the user asks for more, and stay practical.',
      },
      ...cleaned.slice(-12),
    ],
  }

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      const errorText = await response.text()
      return res
        .status(response.status)
        .json({ error: 'OpenAI request failed.', details: errorText })
    }

    const data = await response.json()
    const reply = data?.choices?.[0]?.message?.content?.trim()
    if (!reply) {
      return res.status(502).json({ error: 'OpenAI returned no content.' })
    }

    return res.json({ reply })
  } catch (error) {
    return res.status(500).json({ error: error?.message || 'OpenAI failed.' })
  }
})

app.post('/plant-health', async (req, res) => {
  const imageBase64 = String(req.body?.imageBase64 || '').trim()
  const plantName = String(req.body?.plantName || '').trim()
  const mimeType = String(req.body?.mimeType || 'image/jpeg').trim()

  if (!imageBase64) {
    return res.status(400).json({ error: 'imageBase64 is required.' })
  }

  const { key, baseUrl, detailModel } = getOpenAiConfig()
  if (!key) {
    return res.status(500).json({ error: 'OpenAI key not configured.' })
  }

  const cleaned = imageBase64.replace(/^data:image\/\w+;base64,/, '')
  const imageUrl = `data:${mimeType};base64,${cleaned}`
  const hintText = plantName
    ? `The plant might be: ${plantName}.`
    : 'Identify the plant from the image.'

  const prompt =
    'You are a plant health assistant. Analyze the plant photo and return JSON only with keys: plantNameGuess (string), scientificNameGuess (string), healthStatus (string), confidence (number 0-1), issues (array of {label, detail}), recommendations (array of strings), homeSuitability (string). healthStatus should be Healthy, Needs attention, or Uncertain. Keep responses concise, ASCII only.'

  const payload = {
    model: detailModel,
    temperature: 0.2,
    max_tokens: 520,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: prompt },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `${hintText} Check for visible stress or disease and suggest next steps.`,
          },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      },
    ],
  }

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      const errorText = await response.text()
      return res
        .status(response.status)
        .json({ error: 'OpenAI request failed.', details: errorText })
    }

    const data = await response.json()
    const content = data?.choices?.[0]?.message?.content?.trim()
    const analysis = parseJsonFromText(content)
    if (!analysis) {
      return res.status(502).json({ error: 'OpenAI returned invalid JSON.' })
    }

    return res.json({ analysis })
  } catch (error) {
    return res.status(500).json({ error: error?.message || 'OpenAI failed.' })
  }
})

app.post('/openai-image', async (req, res) => {
  const plantName = String(req.body?.plantName || '').trim()

  if (!plantName) {
    return res.status(400).json({ error: 'plantName is required.' })
  }

  const { key, baseUrl, imageModel } = getOpenAiConfig()
  if (!key) {
    return res.status(500).json({ error: 'OpenAI key not configured.' })
  }

  const prompt = `High-quality, realistic photo of a healthy ${plantName} plant in a pot, natural light, no people, no text, no food.`
  const payload = {
    model: imageModel,
    prompt,
    size: '512x512',
    response_format: 'b64_json',
  }

  try {
    const response = await fetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })

    if (!response.ok) {
      const errorText = await response.text()
      return res
        .status(response.status)
        .json({ error: 'OpenAI image request failed.', details: errorText })
    }

    const data = await response.json()
    const b64 = data?.data?.[0]?.b64_json
    if (!b64) {
      return res.status(502).json({ error: 'OpenAI returned no image.' })
    }

    const imageUrl = `data:image/png;base64,${b64}`
    return res.json({
      imageUrl,
      imageAlt: `${plantName} plant`,
      source: 'openai',
    })
  } catch (error) {
    return res.status(500).json({ error: error?.message || 'OpenAI failed.' })
  }
})

app.post('/plantnet', async (req, res) => {
  const imageBase64 = String(req.body?.imageBase64 || '').trim()
  const organ = String(req.body?.organ || 'leaf').trim() || 'leaf'
  const fileName = String(req.body?.fileName || 'plant.jpg').trim() || 'plant.jpg'
  const mimeType = String(req.body?.mimeType || 'image/jpeg').trim()
  const requestKey = String(req.body?.plantnetKey || '').trim()

  if (!imageBase64) {
    return res.status(400).json({ error: 'imageBase64 is required.' })
  }

  if (typeof FormData === 'undefined') {
    return res.status(500).json({ error: 'FormData is not available.' })
  }

  const { key } = getPlantNetConfig()
  const effectiveKey = key || requestKey
  if (!effectiveKey) {
    return res.status(500).json({ error: 'PlantNet key not configured.' })
  }

  const cleaned = imageBase64.replace(/^data:image\/\w+;base64,/, '')
  const buffer = Buffer.from(cleaned, 'base64')
  const form = new FormData()
  const blob = new Blob([buffer], { type: mimeType })
  form.append('images', blob, fileName)
  form.append('organs', organ)

  const url = new URL('https://my-api.plantnet.org/v2/identify/all')
  url.searchParams.set('api-key', effectiveKey)

  try {
    const response = await fetch(url.toString(), {
      method: 'POST',
      body: form,
    })

    if (!response.ok) {
      const errorText = await response.text()
      return res
        .status(response.status)
        .json({ error: 'PlantNet request failed.', details: errorText })
    }

    const data = await response.json()
    const results = Array.isArray(data?.results) ? data.results : []
    const trimmed = results.slice(0, 5).map((result) => {
      const species = result?.species || {}
      return {
        score: result?.score ?? 0,
        scientificName:
          species.scientificNameWithoutAuthor || species.scientificName || '',
        commonNames: Array.isArray(species.commonNames)
          ? species.commonNames
          : [],
        family:
          species?.family?.scientificNameWithoutAuthor ||
          species?.family?.scientificName ||
          '',
        genus:
          species?.genus?.scientificNameWithoutAuthor ||
          species?.genus?.scientificName ||
          '',
      }
    })

    return res.json({ results: trimmed })
  } catch (error) {
    return res.status(500).json({ error: error?.message || 'PlantNet failed.' })
  }
})

app.get('/unsplash', async (req, res) => {
  const query = String(req.query.query || req.query.q || '').trim()
  const plantName = String(req.query.plantName || req.query.name || '').trim()
  const searchTerm = query || plantName
  if (!searchTerm) {
    return res.status(400).json({ error: 'query is required.' })
  }

  const { key } = getUnsplashConfig()
  if (!key) {
    return res.status(500).json({ error: 'Unsplash key not configured.' })
  }

  const url = new URL('https://api.unsplash.com/search/photos')
  url.searchParams.set('query', searchTerm)
  url.searchParams.set('orientation', 'landscape')
  url.searchParams.set('content_filter', 'high')
  url.searchParams.set('per_page', '24')

  try {
    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Client-ID ${key}`,
        'Accept-Version': 'v1',
      },
    })

    if (!response.ok) {
      const errorText = await response.text()
      return res
        .status(response.status)
        .json({ error: 'Unsplash request failed.', details: errorText })
    }

    const data = await response.json()
    const results = Array.isArray(data?.results) ? data.results : []
    const result = pickBestUnsplashResult(results, plantName || searchTerm)

    if (!result) {
      return res.status(404).json({ error: 'No relevant image found.' })
    }

    return res.json({
      imageUrl: result.urls?.regular || result.urls?.small,
      imageAlt: result.alt_description || `${searchTerm} plant`,
      photographer: result.user?.name || '',
      photographerUrl: result.user?.links?.html || '',
      sourceUrl: result.links?.html || '',
    })
  } catch (error) {
    return res.status(500).json({ error: error?.message || 'Unsplash failed.' })
  }
})

exports.api = functions.https.onRequest(app)
