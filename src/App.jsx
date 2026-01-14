import { useEffect, useMemo, useRef, useState } from 'react'
import {
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth'
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore'
import { auth, db } from './firebase'
import { seedPlants } from './data/seedPlants'
import {
  fetchCareGuide,
  fetchDetailedCare,
  fetchUnsplashImage,
  getFallbackCareGuide,
} from './utils/plantApi'
import {
  analyzePlantHealth,
  identifyPlantFromPhoto,
  preparePlantImage,
  sendBetaChat,
} from './utils/betaApi'

const startOfWeek = (date = new Date()) => {
  const working = new Date(date)
  const day = working.getDay()
  const diff = working.getDate() - day + (day === 0 ? -6 : 1)
  working.setDate(diff)
  working.setHours(0, 0, 0, 0)
  return working
}

const isWateredThisWeek = (lastWateredAt) => {
  if (!lastWateredAt) return false
  const wateredDate =
    typeof lastWateredAt.toDate === 'function'
      ? lastWateredAt.toDate()
      : new Date(lastWateredAt)
  return wateredDate >= startOfWeek(new Date())
}

const toMillis = (value) => {
  if (!value) return 0
  if (typeof value.toMillis === 'function') return value.toMillis()
  if (value instanceof Date) return value.getTime()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? 0 : parsed.getTime()
}

const withTimeout = (promise, timeoutMs, message) => {
  let timeoutId
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(message || 'Operation timed out.'))
    }, timeoutMs)
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timeoutId)
  })
}

const getStoredPlantNetKey = () => {
  if (typeof window === 'undefined') return ''
  try {
    return window.localStorage.getItem('plantnetKey') || ''
  } catch (error) {
    return ''
  }
}

const formatGuideLines = (guide = '') =>
  guide
    .split('\n')
    .map((line) => line.replace(/^[-*\u2022\d.]+\s*/, '').trim())
    .filter(Boolean)

const normalizePlantName = (value = '') =>
  value
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')

const normalizeGuideLabel = (label) => {
  const clean = label.trim()
  const key = clean.toLowerCase()
  const map = {
    temp: 'Temperature',
    temperature: 'Temperature',
    light: 'Light',
    water: 'Water',
    humidity: 'Humidity',
    fertilizer: 'Fertilizer',
    soil: 'Soil',
  }
  return map[key] || clean
}

const buildSectionsFromGuide = (guide = '') => {
  const lines = formatGuideLines(guide)
  return lines.map((line) => {
    const [labelPart, ...rest] = line.split(':')
    if (!rest.length) {
      return { label: 'Care', value: line }
    }
    return {
      label: normalizeGuideLabel(labelPart),
      value: rest.join(':').trim(),
    }
  })
}

const truncateText = (text, maxLength = 110) => {
  if (!text) return ''
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength - 1)}...`
}

const isStarterPlant = (plant) =>
  Boolean(plant?.isStarter || plant?.careSource === 'seed')

const getPlantTags = (plant) => {
  const tags = Array.isArray(plant?.tags) ? plant.tags : []
  const combined =
    tags.length > 0
      ? tags
      : plant?.environment
        ? [plant.environment]
        : []
  const unique = []
  combined.forEach((tag) => {
    if (tag && !unique.includes(tag)) {
      unique.push(tag)
    }
  })
  return unique.slice(0, 4)
}

const getSummarySections = (plant) => {
  if (!plant) return []
  const sections =
    plant?.careDetails?.sections?.length > 0
      ? plant.careDetails.sections
      : buildSectionsFromGuide(plant.careGuide || '')
  return sections.slice(0, 4).map((section) => ({
    label: section.label,
    value: truncateText(section.value, 90),
  }))
}

const splitPlantName = (name = '') => {
  const match = name.match(/^(.*?)\s*\(([^)]+)\)$/)
  if (match) {
    return { common: match[1].trim(), scientific: match[2].trim() }
  }
  return { common: name, scientific: '' }
}

const buildPreviewPlant = (plant, index) => ({
  id: `preview-${index}`,
  name: plant.name,
  nameKey: normalizePlantName(plant.name),
  environment: plant.environment,
  tags: plant.tags,
  careGuide: plant.careGuide,
  careDetails: plant.careDetails,
  careSource: 'seed',
  careDetailsSource: 'seed',
  imageUrl: plant.localImage || '/plant-placeholder.svg',
  imageAlt: plant.localImageAlt || `${plant.name} plant`,
  imageAttribution: {
    photographer: 'PlantCarePal',
    photographerUrl: '',
    sourceUrl: '',
    source: plant.localImage ? 'Local' : 'Placeholder',
  },
  imageSource: plant.localImage ? 'local' : 'placeholder',
  archived: false,
  pinned: false,
  isStarter: true,
  isPreview: true,
  createdAt: null,
  lastWateredAt: null,
})

const mergeCareDetails = (existing, incoming) => {
  if (!incoming) return existing || null
  if (!existing) return incoming

  const merged = { ...existing, ...incoming }
  if (!incoming.sections?.length && existing.sections?.length) {
    merged.sections = existing.sections
  }
  if (!incoming.tips?.length && existing.tips?.length) {
    merged.tips = existing.tips
  }
  if (!incoming.overview && existing.overview) {
    merged.overview = existing.overview
  }
  if (!incoming.localNames?.length && existing.localNames?.length) {
    merged.localNames = existing.localNames
  }
  return merged
}

const buildImageUpdate = (imageData, plantName) => {
  if (!imageData?.imageUrl || imageData.imageUrl === '/plant-placeholder.svg') {
    return null
  }

  const source = imageData.source || 'unsplash'
  const imageAlt = imageData.imageAlt || `${plantName} plant`

  if (source === 'openai') {
    return {
      imageUrl: imageData.imageUrl,
      imageAlt,
      imageAttribution: {
        photographer: '',
        photographerUrl: '',
        sourceUrl: '',
        source: 'OpenAI',
      },
      imageSource: 'openai',
    }
  }

  return {
    imageUrl: imageData.imageUrl,
    imageAlt,
    imageAttribution: {
      photographer: imageData.photographer || '',
      photographerUrl: imageData.photographerUrl || '',
      sourceUrl: imageData.sourceUrl || '',
      source: 'Unsplash',
    },
    imageSource: 'unsplash',
  }
}

const IMAGE_STOP_WORDS = new Set([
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
])

const IMAGE_NEGATIVE_TOKENS = new Set([
  'bowl',
  'plate',
  'dish',
  'kitchen',
  'food',
  'salad',
  'smoothie',
  'dessert',
  'fruit',
  'mushroom',
  'avocado',
  'slice',
  'sliced',
])

const tokenizeImageText = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .map((token) => token.trim())
    .filter((token) => token.length > 1)

const getImageAliasTokens = (plantName) => {
  const name = String(plantName || '').toLowerCase()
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

const isLikelyRelevantImage = (plant) => {
  if (!plant?.imageAlt || !plant?.name) return true

  const altTokens = new Set(tokenizeImageText(plant.imageAlt))
  for (const token of IMAGE_NEGATIVE_TOKENS) {
    if (altTokens.has(token)) return false
  }

  const nameTokens = tokenizeImageText(plant.name).filter(
    (token) => !IMAGE_STOP_WORDS.has(token),
  )
  const keywords = new Set([...nameTokens, ...getImageAliasTokens(plant.name)])
  if (!keywords.size) return true

  for (const token of keywords) {
    if (altTokens.has(token)) return true
  }

  const genericPlantTokens = ['plant', 'tree', 'leaf', 'leaves', 'foliage']
  return genericPlantTokens.some((token) => altTokens.has(token))
}

const getPageFromHash = () =>
  typeof window !== 'undefined' && window.location.hash === '#guide'
    ? 'guide'
    : 'dashboard'

const formatDate = (value) => {
  if (!value) return 'Not yet'
  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value)
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  })
}

const plantStatsLabel = (plants) => {
  if (!plants.length) return 'No plants yet'
  if (plants.length === 1) return '1 plant tracked'
  return `${plants.length} plants tracked`
}

const SiteFooter = ({ musicOn, onToggleMusic, audioRef }) => (
  <footer className="mt-10 pb-8 text-center text-xs text-emerald-900/60">
    <div className="flex flex-col items-center gap-3">
      <button
        type="button"
        onClick={onToggleMusic}
        aria-pressed={musicOn}
        className="rounded-full border border-emerald-200 bg-white px-4 py-2 text-xs font-semibold uppercase tracking-[0.3em] text-emerald-800 shadow-sm transition hover:border-emerald-400 hover:bg-emerald-50"
      >
        {musicOn ? 'Pause music' : 'Play music'}
      </button>
      <p>Music by Geoff Harvey from Pixabay</p>
      <p>Website by Rasik Tiwari</p>
    </div>
    <audio ref={audioRef} src="/music/backgroundmusic.mp3" loop preload="none" />
  </footer>
)

function App() {
  const [user, setUser] = useState(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [authMode, setAuthMode] = useState('signin')
  const [authForm, setAuthForm] = useState({ email: '', password: '' })
  const [authError, setAuthError] = useState('')
  const [authPending, setAuthPending] = useState(false)

  const [plants, setPlants] = useState([])
  const [plantsLoading, setPlantsLoading] = useState(false)
  const [plantsError, setPlantsError] = useState('')
  const [seedStatus, setSeedStatus] = useState('idle')

  const [newPlantName, setNewPlantName] = useState('')
  const [newPlantStatus, setNewPlantStatus] = useState('idle')
  const [newPlantError, setNewPlantError] = useState('')
  const [wateredUpdatingId, setWateredUpdatingId] = useState('')
  const [pinUpdatingId, setPinUpdatingId] = useState('')
  const [deleteUpdatingId, setDeleteUpdatingId] = useState('')
  const [activePlantId, setActivePlantId] = useState('')
  const [detailStatus, setDetailStatus] = useState('idle')
  const [detailError, setDetailError] = useState('')
  const [page, setPage] = useState(getPageFromHash())
  const [musicOn, setMusicOn] = useState(false)
  const [betaOpen, setBetaOpen] = useState(false)
  const [betaTab, setBetaTab] = useState('chat')
  const [betaChatInput, setBetaChatInput] = useState('')
  const [betaChatStatus, setBetaChatStatus] = useState('idle')
  const [betaChatError, setBetaChatError] = useState('')
  const [betaChatMessages, setBetaChatMessages] = useState([
    {
      role: 'assistant',
      content:
        'Welcome to Beta. Ask anything about plant care or try the photo scan.',
    },
  ])
  const [scanStatus, setScanStatus] = useState('idle')
  const [scanError, setScanError] = useState('')
  const [scanPayload, setScanPayload] = useState(null)
  const [scanPreview, setScanPreview] = useState('')
  const [scanResult, setScanResult] = useState(null)
  const [scanOrgan, setScanOrgan] = useState('leaf')
  const [plantNetKey, setPlantNetKey] = useState(() => getStoredPlantNetKey())
  const [plantNetKeyInput, setPlantNetKeyInput] = useState(() =>
    getStoredPlantNetKey(),
  )
  const [plantNetKeyStatus, setPlantNetKeyStatus] = useState('idle')
  const [plantNetKeyError, setPlantNetKeyError] = useState('')

  const seededUsersRef = useRef(new Set())
  const detailRequestsRef = useRef(new Set())
  const imageRequestsRef = useRef(new Set())
  const nameKeySyncRef = useRef(new Set())
  const audioRef = useRef(null)
  const previewPlants = useMemo(
    () => seedPlants.map((plant, index) => buildPreviewPlant(plant, index)),
    [],
  )

  useEffect(() => {
    const handleHashChange = () => setPage(getPageFromHash())
    if (typeof window !== 'undefined') {
      window.addEventListener('hashchange', handleHashChange)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('hashchange', handleHashChange)
      }
    }
  }, [])

  const navigateTo = (next) => {
    if (typeof window === 'undefined') return
    window.location.hash = next === 'guide' ? '#guide' : ''
  }

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser)
      setAuthLoading(false)
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    if (!user) {
      setPlants([])
      setPlantsLoading(false)
      return
    }

    setPlantsLoading(true)
    setPlantsError('')

    const plantsRef = collection(db, 'users', user.uid, 'plants')
    const plantsQuery = query(plantsRef, orderBy('createdAt', 'desc'))
    const unsubscribe = onSnapshot(
      plantsQuery,
      (snapshot) => {
        const nextPlants = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...docSnap.data(),
        }))
        const nameKeyUpdates = []
        nextPlants.forEach((plant) => {
          const derivedKey = normalizePlantName(plant.name || '')
          if (!derivedKey) return
          if (plant.nameKey === derivedKey) return
          if (nameKeySyncRef.current.has(plant.id)) return
          nameKeySyncRef.current.add(plant.id)
          nameKeyUpdates.push(
            updateDoc(doc(db, 'users', user.uid, 'plants', plant.id), {
              nameKey: derivedKey,
            }),
          )
        })
        if (nameKeyUpdates.length) {
          Promise.allSettled(nameKeyUpdates).catch(() => null)
        }
        nextPlants.sort((a, b) => {
          const aPinned = Boolean(a?.pinned)
          const bPinned = Boolean(b?.pinned)
          if (aPinned !== bPinned) {
            return aPinned ? -1 : 1
          }
          const aStarter = isStarterPlant(a)
          const bStarter = isStarterPlant(b)
          if (aStarter !== bStarter) {
            return aStarter ? -1 : 1
          }
          const aDate = toMillis(a?.createdAt)
          const bDate = toMillis(b?.createdAt)
          return bDate - aDate
        })
        setPlants(nextPlants)
        setPlantsLoading(false)
      },
      () => {
        setPlantsError('Unable to load plants right now.')
        setPlantsLoading(false)
      },
    )

    return unsubscribe
  }, [user])

  useEffect(() => {
    if (!user) return
    if (seededUsersRef.current.has(user.uid)) return
    seededUsersRef.current.add(user.uid)

    const seedPlantsForUser = async () => {
      setSeedStatus('loading')
      const plantsRef = collection(db, 'users', user.uid, 'plants')
      const seedSnapshot = await getDocs(
        query(plantsRef, where('careSource', '==', 'seed')),
      )
      const seedDocsByName = new Map()
      seedSnapshot.forEach((docSnap) => {
        const data = docSnap.data()
        const key = normalizePlantName(data?.name || '')
        if (key) {
          seedDocsByName.set(key, { ref: docSnap.ref, data })
        }
      })

      const batch = writeBatch(db)
      const imageTargets = []
      let hasWrites = false

      seedPlants.forEach((plant) => {
        const nameKey = normalizePlantName(plant.name)
        const existing = seedDocsByName.get(nameKey)
        const localImageUrl = plant.localImage || ''
        const localImageAlt = plant.localImageAlt || `${plant.name} plant`
        if (existing) {
          if (existing.data?.archived) {
            return
          }
          const updates = {
            isStarter: true,
            environment: plant.environment,
            tags: plant.tags,
            careDetails: plant.careDetails,
            careDetailsSource: 'seed',
            nameKey,
          }

          if (!existing.data?.careGuide) {
            updates.careGuide = plant.careGuide
          }
          if (!existing.data?.careSource) {
            updates.careSource = 'seed'
          }

          if (localImageUrl) {
            updates.imageUrl = localImageUrl
            updates.imageAlt = localImageAlt
            updates.imageAttribution = {
              photographer: 'PlantCarePal',
              photographerUrl: '',
              sourceUrl: '',
              source: 'Local',
            }
            updates.imageSource = 'local'
          }

          batch.update(existing.ref, updates)
          hasWrites = true

          const needsImage =
            !localImageUrl &&
            (!existing.data?.imageUrl || existing.data?.imageSource !== 'unsplash')
          if (needsImage) {
            imageTargets.push({ ref: existing.ref, name: plant.name })
          }
        } else {
          const plantRef = doc(plantsRef)
          batch.set(plantRef, {
            name: plant.name,
            nameKey,
            environment: plant.environment,
            tags: plant.tags,
            careGuide: plant.careGuide,
            careDetails: plant.careDetails,
            careDetailsSource: 'seed',
            imageUrl: localImageUrl || '/plant-placeholder.svg',
            imageAlt: localImageAlt,
            imageAttribution: {
              photographer: 'PlantCarePal',
              photographerUrl: '',
              sourceUrl: '',
              source: localImageUrl ? 'Local' : 'Placeholder',
            },
            careSource: 'seed',
            imageSource: localImageUrl ? 'local' : 'placeholder',
            isStarter: true,
            pinned: false,
            archived: false,
            createdAt: serverTimestamp(),
            lastWateredAt: null,
          })
          hasWrites = true
          if (!localImageUrl) {
            imageTargets.push({ ref: plantRef, name: plant.name })
          }
        }
      })

      if (hasWrites) {
        await batch.commit()
      }
      setSeedStatus('done')

      if (imageTargets.length) {
        Promise.allSettled(
          imageTargets.map((target) => fetchUnsplashImage(target.name)),
        )
          .then((results) => {
            const updates = results.map((result, index) => {
              if (result.status !== 'fulfilled') return null
              const imageUpdate = buildImageUpdate(
                result.value,
                imageTargets[index].name,
              )
              if (!imageUpdate) return null
              return updateDoc(imageTargets[index].ref, imageUpdate)
            })
            return Promise.all(updates.filter(Boolean))
          })
          .catch(() => null)
      }

      await setDoc(
        doc(db, 'users', user.uid),
        { seededAt: serverTimestamp() },
        { merge: true },
      )
    }

    seedPlantsForUser().catch(() => setSeedStatus('error'))
  }, [user])

  useEffect(() => {
    if (!user || !plants.length) return

    const targets = plants.filter((plant) => {
      if (!plant || plant.isPreview) return false
      if (plant.archived) return false
      if (!plant.id || !plant.name) return false
      if (imageRequestsRef.current.has(plant.id)) return false

      const imageUrl = plant.imageUrl || ''
      const isPlaceholder =
        !imageUrl || imageUrl.includes('plant-placeholder')
      const isLowRelevance =
        plant.imageSource === 'unsplash' && !isLikelyRelevantImage(plant)

      if (plant.imageSource === 'local' || plant.imageSource === 'openai') {
        return false
      }

      if (isPlaceholder || isLowRelevance) {
        return true
      }

      return false
    })

    if (!targets.length) return

    targets.forEach((plant) => {
      imageRequestsRef.current.add(plant.id)
    })

    Promise.allSettled(targets.map((plant) => fetchUnsplashImage(plant.name)))
      .then((results) => {
        const updates = results.map((result, index) => {
          if (result.status !== 'fulfilled') return null
          const imageUpdate = buildImageUpdate(
            result.value,
            targets[index].name,
          )
          if (!imageUpdate) return null
          return updateDoc(
            doc(db, 'users', user.uid, 'plants', targets[index].id),
            imageUpdate,
          )
        })
        return Promise.all(updates.filter(Boolean))
      })
      .catch(() => null)
  }, [plants, user])

  const visiblePlants = useMemo(() => {
    const seen = new Set()
    return plants
      .filter((plant) => !plant.archived)
      .filter((plant) => {
        const key = plant.nameKey || normalizePlantName(plant.name || '')
        if (!key) return true
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
  }, [plants])
  const displayPlants = useMemo(() => {
    if (!user) return []
    if (visiblePlants.length > 0) return visiblePlants
    if (plantsLoading || seedStatus === 'loading') return previewPlants
    return visiblePlants
  }, [plantsLoading, previewPlants, seedStatus, user, visiblePlants])
  const showPreview = useMemo(
    () => displayPlants.some((plant) => plant.isPreview),
    [displayPlants],
  )
  const wateredCount = useMemo(
    () =>
      visiblePlants.filter((plant) => isWateredThisWeek(plant.lastWateredAt))
        .length,
    [visiblePlants],
  )
  const activePlant = useMemo(
    () => displayPlants.find((plant) => plant.id === activePlantId) || null,
    [displayPlants, activePlantId],
  )
  const activeCareDetails = useMemo(() => {
    if (!activePlant) return null
    if (
      activePlant.careDetails?.sections?.length ||
      activePlant.careDetails?.localNames?.length
    ) {
      return activePlant.careDetails
    }
    const fallbackSections = buildSectionsFromGuide(activePlant.careGuide || '')
    if (!fallbackSections.length) return null
    return {
      overview: '',
      sections: fallbackSections,
      tips: [],
      localNames: [],
    }
  }, [activePlant])
  const detailSections = activeCareDetails?.sections || []
  const detailTips = activeCareDetails?.tips || []
  const detailLocalNames = activeCareDetails?.localNames || []
  const detailOverview =
    activeCareDetails?.overview ||
    (detailStatus === 'loading'
      ? 'Crafting a detailed care plan with GPT-4...'
      : 'Detailed care plan will appear here once generated.')
  const activeWateredThisWeek = activePlant
    ? isWateredThisWeek(activePlant.lastWateredAt)
    : false
  const activePlantName = activePlant
    ? splitPlantName(activePlant.name || '')
    : { common: '', scientific: '' }
  const handleAuthChange = (field) => (event) => {
    setAuthForm((prev) => ({ ...prev, [field]: event.target.value }))
  }

  const handleAuthSubmit = async (event) => {
    event.preventDefault()
    setAuthError('')
    setAuthPending(true)

    try {
      if (authMode === 'signup') {
        await createUserWithEmailAndPassword(auth, authForm.email, authForm.password)
      } else {
        await signInWithEmailAndPassword(auth, authForm.email, authForm.password)
      }
    } catch (error) {
      setAuthError(error?.message || 'Unable to authenticate.')
    } finally {
      setAuthPending(false)
    }
  }

  const handleLogout = async () => {
    setActivePlantId('')
    await signOut(auth)
  }

  const handleGoogleSignIn = async () => {
    setAuthError('')
    setAuthPending(true)
    const provider = new GoogleAuthProvider()

    try {
      await signInWithPopup(auth, provider)
    } catch (error) {
      if (
        error?.code === 'auth/popup-blocked' ||
        error?.code === 'auth/popup-closed-by-user' ||
        error?.code === 'auth/operation-not-supported-in-this-environment'
      ) {
        await signInWithRedirect(auth, provider)
        return
      }
      setAuthError(error?.message || 'Unable to sign in with Google.')
    } finally {
      setAuthPending(false)
    }
  }

  const handleOpenPlantByName = (name) => {
    const match = displayPlants.find((plant) => plant.name === name)
    if (match) {
      setActivePlantId(match.id)
    }
  }

  const handleImageError = (event) => {
    event.currentTarget.onerror = null
    event.currentTarget.src = '/plant-placeholder.svg'
  }

  const handleToggleMusic = () => {
    const audio = audioRef.current
    if (!audio) return
    if (musicOn) {
      audio.pause()
      setMusicOn(false)
      return
    }
    setMusicOn(true)
  }

  const handleOpenBeta = (tab = 'chat') => {
    setBetaTab(tab)
    setBetaOpen(true)
  }

  const handleCloseBeta = () => {
    setBetaOpen(false)
  }

  const handleBetaChatSubmit = async (event) => {
    event.preventDefault()
    if (betaChatStatus === 'loading') return
    const trimmed = betaChatInput.trim()
    if (!trimmed) return

    const nextMessages = [
      ...betaChatMessages,
      { role: 'user', content: trimmed },
    ]
    setBetaChatMessages(nextMessages)
    setBetaChatInput('')
    setBetaChatError('')
    setBetaChatStatus('loading')

    try {
      const reply = await sendBetaChat(nextMessages.slice(-12))
      setBetaChatMessages((prev) => [...prev, { role: 'assistant', content: reply }])
      setBetaChatStatus('idle')
    } catch (error) {
      setBetaChatError(error?.message || 'Unable to reach the beta assistant.')
      setBetaChatStatus('idle')
    }
  }

  const handleScanImageChange = async (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    setScanError('')
    setScanStatus('idle')
    setScanResult(null)

    try {
      const payload = await preparePlantImage(file)
      setScanPayload(payload)
      setScanPreview(payload.dataUrl)
    } catch (error) {
      setScanPayload(null)
      setScanPreview('')
      setScanError(error?.message || 'Unable to read that image.')
    } finally {
      event.target.value = ''
    }
  }

  const handleResetScan = () => {
    setScanPayload(null)
    setScanPreview('')
    setScanResult(null)
    setScanError('')
    setScanStatus('idle')
  }

  const handleAnalyzeScan = async () => {
    if (!scanPayload || scanStatus === 'loading') return
    setScanStatus('loading')
    setScanError('')

    let identification = null
    let identificationError = ''
    try {
      identification = await identifyPlantFromPhoto({
        dataUrl: scanPayload.dataUrl,
        fileName: scanPayload.fileName,
        mimeType: scanPayload.mimeType,
        organ: scanOrgan,
        plantnetKey: plantNetKey || undefined,
      })
    } catch (error) {
      identificationError = error?.message || 'Unable to identify the plant.'
    }

    const topMatch = identification?.results?.[0]
    const hintName =
      topMatch?.scientificName || topMatch?.commonNames?.[0] || ''

    let health = null
    let healthError = ''
    try {
      health = await analyzePlantHealth({
        dataUrl: scanPayload.dataUrl,
        mimeType: scanPayload.mimeType,
        plantName: hintName,
      })
    } catch (error) {
      healthError = error?.message || 'Unable to analyze plant health.'
    }

    if (!identification && !health) {
      setScanError(identificationError || healthError || 'Unable to analyze the plant.')
      setScanStatus('error')
      return
    }

    setScanResult({
      identification,
      identificationError,
      health,
      healthError,
    })
    setScanStatus('success')
  }

  const handleSavePlantNetKey = (event) => {
    event.preventDefault()
    const trimmed = plantNetKeyInput.trim()
    setPlantNetKeyError('')
    if (!trimmed) {
      setPlantNetKeyError('Enter a valid PlantNet key first.')
      return
    }
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('plantnetKey', trimmed)
      } catch (error) {
        setPlantNetKeyError('Unable to store the key in this browser.')
        return
      }
    }
    setPlantNetKey(trimmed)
    setPlantNetKeyStatus('saved')
    setTimeout(() => setPlantNetKeyStatus('idle'), 2000)
  }

  const handleClearPlantNetKey = () => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem('plantnetKey')
      } catch (error) {
        setPlantNetKeyError('Unable to clear the key in this browser.')
        return
      }
    }
    setPlantNetKey('')
    setPlantNetKeyInput('')
    setPlantNetKeyStatus('cleared')
    setTimeout(() => setPlantNetKeyStatus('idle'), 2000)
  }

  useEffect(() => {
    if (!musicOn) return
    const audio = audioRef.current
    if (!audio) return
    if (!audio.paused) return
    audio.volume = 0.35
    const playPromise = audio.play()
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => setMusicOn(false))
    }
  }, [musicOn])

  const footer = (
    <SiteFooter
      musicOn={musicOn}
      onToggleMusic={handleToggleMusic}
      audioRef={audioRef}
    />
  )

  const topScanMatch = scanResult?.identification?.results?.[0] || null
  const scanMatches =
    scanResult?.identification?.results?.slice(1, 4) || []
  const healthReport = scanResult?.health || null
  const healthIssues = Array.isArray(healthReport?.issues)
    ? healthReport.issues
    : []
  const healthRecommendations = Array.isArray(healthReport?.recommendations)
    ? healthReport.recommendations
    : []

  const betaModal = betaOpen ? (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-emerald-950/50 px-4 py-6 sm:items-center sm:py-8">
      <div className="relative w-full max-w-5xl rounded-3xl bg-white shadow-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex flex-col gap-3 border-b border-emerald-100 px-6 py-4 md:flex-row md:items-center md:justify-between">
          <div>
            <p className="text-xs uppercase tracking-[0.4em] text-emerald-500">
              Beta test
            </p>
            <h3 className="font-display text-2xl text-emerald-950">
              PlantCarePal Lab
            </h3>
            <p className="mt-1 text-sm text-emerald-900/70">
              Chat with the assistant or scan a plant photo for insights.
            </p>
          </div>
          <button
            type="button"
            onClick={handleCloseBeta}
            className="rounded-full border border-emerald-200 px-4 py-2 text-xs font-semibold uppercase tracking-[0.3em] text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
          >
            Close
          </button>
        </div>

        <div className="flex flex-col gap-6 p-6 lg:flex-row">
          <div className="flex flex-row gap-2 lg:flex-col lg:w-52">
            <button
              type="button"
              onClick={() => setBetaTab('chat')}
              className={`rounded-2xl px-4 py-3 text-sm font-semibold transition ${
                betaTab === 'chat'
                  ? 'bg-emerald-900 text-emerald-50'
                  : 'border border-emerald-200 text-emerald-900 hover:border-emerald-400 hover:bg-emerald-50'
              }`}
            >
              Chatbot
            </button>
            <button
              type="button"
              onClick={() => setBetaTab('scan')}
              className={`rounded-2xl px-4 py-3 text-sm font-semibold transition ${
                betaTab === 'scan'
                  ? 'bg-emerald-900 text-emerald-50'
                  : 'border border-emerald-200 text-emerald-900 hover:border-emerald-400 hover:bg-emerald-50'
              }`}
            >
              Photo scan
            </button>
            <button
              type="button"
              onClick={() => setBetaTab('keys')}
              className={`rounded-2xl px-4 py-3 text-sm font-semibold transition ${
                betaTab === 'keys'
                  ? 'bg-emerald-900 text-emerald-50'
                  : 'border border-emerald-200 text-emerald-900 hover:border-emerald-400 hover:bg-emerald-50'
              }`}
            >
              API keys
            </button>
          </div>

          <div className="flex-1">
            {betaTab === 'chat' ? (
              <div className="flex h-full flex-col">
                <div className="h-72 overflow-y-auto rounded-3xl border border-emerald-100 bg-emerald-50/70 p-4 sm:h-80">
                  {betaChatMessages.map((message, index) => (
                    <div
                      key={`${message.role}-${index}`}
                      className={`mb-3 flex ${
                        message.role === 'user' ? 'justify-end' : 'justify-start'
                      }`}
                    >
                      <div
                        className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm ${
                          message.role === 'user'
                            ? 'bg-emerald-900 text-emerald-50'
                            : 'border border-emerald-100 bg-white text-emerald-900'
                        }`}
                      >
                        {message.content}
                      </div>
                    </div>
                  ))}
                  {betaChatStatus === 'loading' ? (
                    <p className="text-xs text-emerald-800/70">
                      Thinking...
                    </p>
                  ) : null}
                </div>

                {betaChatError ? (
                  <div className="mt-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                    {betaChatError}
                  </div>
                ) : null}

                <form
                  onSubmit={handleBetaChatSubmit}
                  className="mt-4 flex flex-col gap-3 sm:flex-row"
                >
                  <input
                    type="text"
                    value={betaChatInput}
                    onChange={(event) => setBetaChatInput(event.target.value)}
                    placeholder="Ask about lighting, watering, pests..."
                    className="flex-1 rounded-2xl border border-emerald-100 bg-white px-4 py-3 text-base text-emerald-900 shadow-sm focus:border-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-200 sm:text-sm"
                  />
                  <button
                    type="submit"
                    disabled={betaChatStatus === 'loading' || !betaChatInput.trim()}
                    className="rounded-2xl bg-emerald-900 px-6 py-3 text-sm font-semibold text-emerald-50 shadow-lg shadow-emerald-200 transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-70"
                  >
                    {betaChatStatus === 'loading' ? 'Sending...' : 'Send'}
                  </button>
                </form>
              </div>
            ) : betaTab === 'scan' ? (
              <div className="space-y-4">
                <div className="rounded-3xl border border-emerald-100 bg-emerald-50/70 p-4">
                  <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                    Upload a plant photo
                  </p>
                  <p className="mt-2 text-sm text-emerald-900/70">
                    Use a clear photo of leaves or the full plant for best results.
                  </p>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleScanImageChange}
                    className="mt-3 w-full rounded-2xl border border-emerald-100 bg-white px-4 py-3 text-base text-emerald-900 shadow-sm sm:text-sm"
                  />
                  <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-center">
                    <div>
                      <label className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                        Photo focus
                      </label>
                      <select
                        value={scanOrgan}
                        onChange={(event) => setScanOrgan(event.target.value)}
                        className="mt-2 w-full rounded-2xl border border-emerald-100 bg-white px-3 py-2 text-base text-emerald-900 sm:text-sm"
                      >
                        <option value="leaf">Leaf</option>
                        <option value="flower">Flower</option>
                        <option value="fruit">Fruit</option>
                        <option value="bark">Bark</option>
                        <option value="habit">Whole plant</option>
                      </select>
                    </div>
                    <button
                      type="button"
                      onClick={handleAnalyzeScan}
                      disabled={!scanPayload || scanStatus === 'loading'}
                      className="rounded-2xl bg-emerald-900 px-5 py-3 text-sm font-semibold text-emerald-50 shadow-lg shadow-emerald-200 transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-70"
                    >
                      {scanStatus === 'loading' ? 'Analyzing...' : 'Analyze photo'}
                    </button>
                    <button
                      type="button"
                      onClick={handleResetScan}
                      disabled={!scanPayload}
                      className="rounded-2xl border border-emerald-200 px-5 py-3 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-70"
                    >
                      Clear
                    </button>
                  </div>
                  {scanError ? (
                    <div className="mt-4 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                      {scanError}
                    </div>
                  ) : null}
                </div>

                <div className="grid gap-4 lg:grid-cols-[1fr_1.2fr]">
                  <div className="overflow-hidden rounded-3xl border border-emerald-100 bg-white">
                    {scanPreview ? (
                      <img
                        src={scanPreview}
                        alt="Uploaded plant preview"
                        className="h-64 w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-64 items-center justify-center text-sm text-emerald-900/60">
                        Upload a photo to preview it here.
                      </div>
                    )}
                  </div>

                  <div className="space-y-4">
                    <div className="rounded-3xl border border-emerald-100 bg-white p-4">
                      <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                        Identification
                      </p>
                      {topScanMatch ? (
                        <div className="mt-3 text-sm text-emerald-900">
                          <p className="font-semibold">
                            {topScanMatch.commonNames?.[0] || 'Likely match'}
                          </p>
                          <p className="text-emerald-900/70">
                            {topScanMatch.scientificName}
                          </p>
                          <p className="mt-2 text-xs text-emerald-900/60">
                            Confidence: {(topScanMatch.score * 100).toFixed(1)}%
                          </p>
                          {scanMatches.length ? (
                            <ul className="mt-3 space-y-1 text-xs text-emerald-900/70">
                              {scanMatches.map((match, index) => (
                                <li key={`${match.scientificName}-${index}`}>
                                  {match.commonNames?.[0] || match.scientificName} (
                                  {(match.score * 100).toFixed(1)}%)
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : scanResult?.identificationError ? (
                        <p className="mt-3 text-sm text-rose-700">
                          {scanResult.identificationError}
                        </p>
                      ) : (
                        <p className="mt-3 text-sm text-emerald-900/70">
                          Identification will appear here.
                        </p>
                      )}
                    </div>

                    <div className="rounded-3xl border border-emerald-100 bg-white p-4">
                      <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                        Health scan
                      </p>
                      {healthReport ? (
                        <div className="mt-3 text-sm text-emerald-900">
                          <p className="font-semibold">
                            {healthReport.healthStatus || 'Uncertain'}
                          </p>
                          {typeof healthReport.confidence === 'number' ? (
                            <p className="text-xs text-emerald-900/60">
                              Confidence: {(healthReport.confidence * 100).toFixed(1)}%
                            </p>
                          ) : null}
                          {healthIssues.length ? (
                            <ul className="mt-3 space-y-2 text-sm text-emerald-900/80">
                              {healthIssues.map((issue, index) => (
                                <li key={`${issue.label}-${index}`}>
                                  <span className="font-semibold">
                                    {issue.label}:
                                  </span>{' '}
                                  {issue.detail}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          {healthRecommendations.length ? (
                            <div className="mt-3">
                              <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                                Recommendations
                              </p>
                              <ul className="mt-2 space-y-1 text-sm text-emerald-900/80">
                                {healthRecommendations.map((tip, index) => (
                                  <li key={`${tip}-${index}`}>{tip}</li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {healthReport.homeSuitability ? (
                            <p className="mt-3 text-sm text-emerald-900/80">
                              <span className="font-semibold">Home fit:</span>{' '}
                              {healthReport.homeSuitability}
                            </p>
                          ) : null}
                        </div>
                      ) : scanResult?.healthError ? (
                        <p className="mt-3 text-sm text-rose-700">
                          {scanResult.healthError}
                        </p>
                      ) : (
                        <p className="mt-3 text-sm text-emerald-900/70">
                          Health insights will appear here.
                        </p>
                      )}
                    </div>
                    <p className="text-xs text-emerald-900/50">
                      Beta results are informational only and may be inaccurate.
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="rounded-3xl border border-emerald-100 bg-white p-5 shadow-sm">
                  <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                    PlantNet key
                  </p>
                  <p className="mt-2 text-sm text-emerald-900/70">
                    Optional for beta scans. Stored only in this browser.
                  </p>
                  <form
                    onSubmit={handleSavePlantNetKey}
                    className="mt-4 space-y-3"
                  >
                    <input
                      type="password"
                      value={plantNetKeyInput}
                      onChange={(event) => {
                        setPlantNetKeyInput(event.target.value)
                        if (plantNetKeyError) setPlantNetKeyError('')
                      }}
                      placeholder="Paste your PlantNet API key"
                      className="w-full rounded-2xl border border-emerald-100 bg-white px-4 py-3 text-base text-emerald-900 shadow-sm focus:border-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-200 sm:text-sm"
                    />
                    {plantNetKeyError ? (
                      <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                        {plantNetKeyError}
                      </div>
                    ) : null}
                    <div className="flex flex-wrap gap-3">
                      <button
                        type="submit"
                        className="rounded-2xl bg-emerald-900 px-5 py-3 text-sm font-semibold text-emerald-50 shadow-lg shadow-emerald-200 transition hover:bg-emerald-800"
                      >
                        Save key
                      </button>
                      <button
                        type="button"
                        onClick={handleClearPlantNetKey}
                        className="rounded-2xl border border-emerald-200 px-5 py-3 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
                      >
                        Clear key
                      </button>
                    </div>
                  </form>
                  <div className="mt-4 text-xs text-emerald-900/60">
                    {plantNetKey
                      ? 'Key saved locally and ready for photo scans.'
                      : 'No local key stored yet.'}
                  </div>
                  {plantNetKeyStatus === 'saved' ? (
                    <div className="mt-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs uppercase tracking-[0.3em] text-emerald-700">
                      Key saved
                    </div>
                  ) : null}
                  {plantNetKeyStatus === 'cleared' ? (
                    <div className="mt-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-2 text-xs uppercase tracking-[0.3em] text-rose-600">
                      Key cleared
                    </div>
                  ) : null}
                </div>
                <div className="rounded-3xl border border-emerald-100 bg-emerald-50/70 p-4 text-sm text-emerald-900/70">
                  If scans fail with a key error, add your PlantNet key here or set
                  it in `functions/.runtimeconfig.json`.
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  ) : null

  useEffect(() => {
    if (!activePlant) {
      setDetailStatus('idle')
      setDetailError('')
    }
  }, [activePlant])

  useEffect(() => {
    if (!user || !activePlant) return
    if (activePlant.isPreview) {
      setDetailStatus('ready')
      setDetailError('')
      return
    }
    const hasSections = activePlant.careDetails?.sections?.length
    const hasLocalNames = activePlant.careDetails?.localNames?.length
    if (hasSections && hasLocalNames) {
      setDetailStatus('ready')
      setDetailError('')
      return
    }
    if (detailRequestsRef.current.has(activePlant.id)) {
      return
    }
    detailRequestsRef.current.add(activePlant.id)

    let cancelled = false
    const loadDetails = async () => {
      setDetailStatus('loading')
      setDetailError('')
      try {
        const details = await fetchDetailedCare(activePlant.name)
        if (cancelled) return
        if (!details) {
          setDetailStatus('error')
          setDetailError('Unable to generate a full care plan right now.')
          return
        }

        const confidence =
          typeof details.confidence === 'number' ? details.confidence : 0
        const shouldRemove =
          details.isPlant === false &&
          confidence >= 0.7 &&
          !activePlant.pinned

        if (shouldRemove) {
          const removalMessage = `Removed "${activePlant.name}" because it does not appear to be a plant.`
          await handleRemovePlant(activePlant, {
            confirm: false,
            reason: removalMessage,
          })
          setDetailStatus('error')
          setDetailError(removalMessage)
          return
        }

        const mergedDetails = mergeCareDetails(activePlant.careDetails, details)
        if (mergedDetails?.sections?.length || mergedDetails?.localNames?.length) {
          await updateDoc(doc(db, 'users', user.uid, 'plants', activePlant.id), {
            careDetails: mergedDetails,
            careDetailsSource: 'openai-advanced',
            careDetailsUpdatedAt: serverTimestamp(),
          })
          setDetailStatus('ready')
        } else {
          setDetailStatus('error')
          setDetailError('Unable to generate a full care plan right now.')
        }
      } catch (error) {
        if (cancelled) return
        setDetailStatus('error')
        setDetailError('Unable to generate a full care plan right now.')
      } finally {
        detailRequestsRef.current.delete(activePlant.id)
      }
    }

    loadDetails()

    return () => {
      cancelled = true
    }
  }, [activePlant, user])

  useEffect(() => {
    if (!activePlantId) return
    const activeMatch = displayPlants.find((plant) => plant.id === activePlantId)
    if (activeMatch) return
    const previewMatch = previewPlants.find((plant) => plant.id === activePlantId)
    if (!previewMatch) return
    const realMatch = displayPlants.find((plant) => plant.name === previewMatch.name)
    if (realMatch) {
      setActivePlantId(realMatch.id)
    }
  }, [activePlantId, displayPlants, previewPlants])

  const handleAddPlant = async (event) => {
    event.preventDefault()
    const trimmedName = newPlantName.trim()
    if (!trimmedName) return
    const nameKey = normalizePlantName(trimmedName)
    if (!nameKey) return

    const existingPlant = plants.find((plant) => {
      const key = plant.nameKey || normalizePlantName(plant.name || '')
      return key === nameKey
    })

    if (existingPlant) {
      setNewPlantError(
        existingPlant.archived
          ? 'Restoring your previously removed plant.'
          : 'That plant is already in your list.',
      )

      if (existingPlant.archived) {
        try {
          await updateDoc(doc(db, 'users', user.uid, 'plants', existingPlant.id), {
            archived: false,
            name: trimmedName,
            nameKey,
          })
          setNewPlantName('')
          setNewPlantStatus('success')
          setTimeout(() => setNewPlantStatus('idle'), 2000)
        } catch (error) {
          setNewPlantError(error?.message || 'Unable to restore that plant.')
          setNewPlantStatus('idle')
        }
      } else {
        setNewPlantStatus('idle')
      }
      return
    }

    setNewPlantStatus('loading')
    setNewPlantError('')

      try {
        const plantRef = await withTimeout(
          addDoc(collection(db, 'users', user.uid, 'plants'), {
            name: trimmedName,
            nameKey,
            tags: ['Custom'],
            careGuide: getFallbackCareGuide(),
            careDetails: null,
            careDetailsSource: 'pending',
            imageUrl: '/plant-placeholder.svg',
            imageAlt: `${trimmedName} plant`,
            imageAttribution: {
              photographer: 'PlantCarePal',
              photographerUrl: '',
              sourceUrl: '',
              source: 'Placeholder',
            },
            careSource: 'fallback',
            imageSource: 'placeholder',
            isStarter: false,
            pinned: false,
            archived: false,
            createdAt: new Date(),
            lastWateredAt: null,
          }),
          12000,
          'Saving is taking too long. Check your connection and try again.',
        )

      setNewPlantName('')
      setNewPlantStatus('success')
      setTimeout(() => setNewPlantStatus('idle'), 2000)

      Promise.allSettled([
        fetchCareGuide(trimmedName),
        fetchUnsplashImage(trimmedName),
      ])
        .then((results) => {
          const [guideResult, imageResult] = results
          const updates = {}

          if (guideResult.status === 'fulfilled' && guideResult.value) {
            updates.careGuide = guideResult.value
            updates.careSource = 'openai'
          }

          if (imageResult.status === 'fulfilled') {
            const imageUpdate = buildImageUpdate(imageResult.value, trimmedName)
            if (imageUpdate) {
              Object.assign(updates, imageUpdate)
            }
          }

          if (Object.keys(updates).length) {
            return updateDoc(plantRef, updates)
          }
          return null
        })
        .catch(() => null)
    } catch (error) {
      setNewPlantError(error?.message || 'Unable to add that plant right now.')
      setNewPlantStatus('error')
    }
  }

  const handleToggleWatered = async (plant) => {
    if (!user || plant?.isPreview) return
    setWateredUpdatingId(plant.id)
    const plantRef = doc(db, 'users', user.uid, 'plants', plant.id)
    const currentlyWatered = isWateredThisWeek(plant.lastWateredAt)
    const nextWateredAt = currentlyWatered ? null : new Date()
    const previousValue = plant.lastWateredAt

    setPlants((prev) =>
      prev.map((item) =>
        item.id === plant.id ? { ...item, lastWateredAt: nextWateredAt } : item,
      ),
    )

    try {
      await updateDoc(plantRef, { lastWateredAt: nextWateredAt })
    } catch (error) {
      setPlants((prev) =>
        prev.map((item) =>
          item.id === plant.id ? { ...item, lastWateredAt: previousValue } : item,
        ),
      )
    } finally {
      setWateredUpdatingId('')
    }
  }

  const handleTogglePin = async (plant) => {
    if (!user || plant?.isPreview) return
    setPinUpdatingId(plant.id)
    const plantRef = doc(db, 'users', user.uid, 'plants', plant.id)
    const nextPinned = !plant.pinned
    const previousValue = plant.pinned

    setPlants((prev) =>
      prev.map((item) =>
        item.id === plant.id ? { ...item, pinned: nextPinned } : item,
      ),
    )

    try {
      await updateDoc(plantRef, { pinned: nextPinned })
    } catch (error) {
      setPlants((prev) =>
        prev.map((item) =>
          item.id === plant.id ? { ...item, pinned: previousValue } : item,
        ),
      )
    } finally {
      setPinUpdatingId('')
    }
  }

  const handleRemovePlant = async (plant, options = {}) => {
    if (!user || plant?.isPreview) return
    const { confirm = true, reason = '' } = options
    const plantName = plant?.name || 'this plant'
    if (confirm) {
      const confirmed = window.confirm(`Remove ${plantName} from your list?`)
      if (!confirmed) return
    }

    setDeleteUpdatingId(plant.id)
    const plantRef = doc(db, 'users', user.uid, 'plants', plant.id)

    try {
      if (isStarterPlant(plant)) {
        await updateDoc(plantRef, { archived: true, pinned: false })
      } else {
        await deleteDoc(plantRef)
      }
      if (activePlantId === plant.id) {
        setActivePlantId('')
      }
      if (!confirm && reason) {
        setPlantsError(reason)
      }
    } catch (error) {
      setPlantsError(error?.message || 'Unable to remove that plant right now.')
    } finally {
      setDeleteUpdatingId('')
    }
  }

  if (authLoading) {
    return (
      <div className="flex min-h-screen flex-col px-6">
        <div className="flex flex-1 items-center justify-center">
          <div className="rounded-3xl bg-white/80 px-6 py-10 text-center shadow-xl shadow-emerald-100">
            <p className="text-sm uppercase tracking-[0.35em] text-emerald-700">
              PlantCarePal
            </p>
            <p className="mt-3 text-lg font-medium text-emerald-900">
              Loading your garden...
            </p>
          </div>
        </div>
          {footer}
          {betaModal}
        </div>
      )
    }

  if (page === 'guide') {
    return (
      <GuideScreen
        user={user}
        onBack={() => navigateTo('dashboard')}
        footer={footer}
      />
    )
  }

  if (!user) {
    return (
      <div className="min-h-screen px-4 py-10">
        <div className="mx-auto flex max-w-6xl flex-col gap-8">
          <header className="rounded-3xl bg-white/70 p-6 shadow-lg shadow-emerald-100 backdrop-blur">
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
              <div>
                <p className="text-xs uppercase tracking-[0.4em] text-emerald-700">
                  PlantCarePal
                </p>
                <h1 className="font-display text-3xl text-emerald-950 md:text-4xl">
                  Your plant care routine, finally in one place.
                </h1>
              </div>
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => navigateTo('guide')}
                    className="rounded-2xl border border-emerald-200 px-5 py-3 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
                  >
                    Planting guide
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenBeta('chat')}
                    className="rounded-2xl border border-emerald-200 px-5 py-3 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
                  >
                    Beta test
                  </button>
                  <div className="rounded-2xl bg-emerald-900 px-5 py-3 text-sm font-medium text-emerald-50 shadow-lg shadow-emerald-200">
                    PWA-ready for your phone
                  </div>
                </div>
            </div>
            <p className="mt-4 max-w-2xl text-base text-emerald-900/70">
              Track weekly watering, generate care guides with GPT-4, and curate a
              personal plant library with Unsplash imagery.
            </p>
          </header>

          <div className="grid gap-6 lg:grid-cols-[1.1fr_0.9fr]">
            <section className="rounded-3xl bg-white/80 p-6 shadow-lg shadow-amber-100 backdrop-blur">
              <h2 className="font-display text-2xl text-emerald-950">
                Care cards that feel like a ritual.
              </h2>
              <p className="mt-3 text-emerald-900/70">
                Create a living dashboard for every plant. Weekly toggles reset
                automatically and guides stay concise for busy days.
              </p>
              <div className="mt-6 grid gap-4 md:grid-cols-2">
                {[
                  'Email + password sign-in via Firebase Auth',
                  'Personalized care notes powered by GPT-4',
                  'Fresh plant imagery from Unsplash',
                  'Unlimited plant collection saved in Firestore',
                ].map((item) => (
                  <div
                    key={item}
                    className="rounded-2xl border border-emerald-100 bg-emerald-50/70 p-4 text-sm text-emerald-900"
                  >
                    {item}
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-3xl bg-white/90 p-6 shadow-xl shadow-emerald-100">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-2xl text-emerald-950">
                  {authMode === 'signin' ? 'Welcome back' : 'Create an account'}
                </h2>
                <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs uppercase tracking-[0.3em] text-emerald-700">
                  Secure login
                </span>
              </div>
              <p className="mt-2 text-sm text-emerald-900/70">
                Use your email to sign in and sync your plants everywhere.
              </p>

              <form className="mt-5 space-y-4" onSubmit={handleAuthSubmit}>
                <button
                  type="button"
                  onClick={handleGoogleSignIn}
                  disabled={authPending}
                  className="w-full rounded-2xl border border-emerald-200 bg-white px-4 py-3 text-sm font-semibold text-emerald-900 shadow-sm transition hover:border-emerald-400 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-70"
                >
                  Continue with Google
                </button>
                <div className="flex items-center gap-3 text-xs uppercase tracking-[0.35em] text-emerald-400">
                  <span className="h-px flex-1 bg-emerald-100" />
                  or
                  <span className="h-px flex-1 bg-emerald-100" />
                </div>
                <div>
                  <label className="text-sm font-medium text-emerald-900">
                    Email
                  </label>
                  <input
                    type="email"
                    required
                    value={authForm.email}
                    onChange={handleAuthChange('email')}
                    className="mt-2 w-full rounded-2xl border border-emerald-100 bg-white px-4 py-3 text-sm text-emerald-900 shadow-sm focus:border-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-200"
                    placeholder="you@example.com"
                  />
                </div>
                <div>
                  <label className="text-sm font-medium text-emerald-900">
                    Password
                  </label>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={authForm.password}
                    onChange={handleAuthChange('password')}
                    className="mt-2 w-full rounded-2xl border border-emerald-100 bg-white px-4 py-3 text-sm text-emerald-900 shadow-sm focus:border-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-200"
                    placeholder="Minimum 6 characters"
                  />
                </div>
                {authError ? (
                  <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                    {authError}
                  </div>
                ) : null}
                <button
                  type="submit"
                  disabled={authPending}
                  className="w-full rounded-2xl bg-emerald-900 px-4 py-3 text-sm font-semibold text-emerald-50 shadow-lg shadow-emerald-200 transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-70"
                >
                  {authPending
                    ? 'Signing you in...'
                    : authMode === 'signin'
                      ? 'Sign in'
                      : 'Create account'}
                </button>
              </form>

              <div className="mt-5 text-sm text-emerald-900/70">
                {authMode === 'signin'
                  ? 'New here?'
                  : 'Already have an account?'}{' '}
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode((mode) => (mode === 'signin' ? 'signup' : 'signin'))
                    setAuthError('')
                  }}
                  className="font-semibold text-emerald-800"
                >
                  {authMode === 'signin' ? 'Create one' : 'Sign in'}
                </button>
              </div>
            </section>
          </div>
        </div>
        {footer}
      </div>
    )
  }

  return (
    <div className="min-h-screen px-4 py-8">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        <header className="rounded-3xl bg-white/80 p-6 shadow-lg shadow-emerald-100 backdrop-blur">
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div>
              <p className="text-xs uppercase tracking-[0.4em] text-emerald-700">
                PlantCarePal Dashboard
              </p>
              <h1 className="font-display text-3xl text-emerald-950 md:text-4xl">
                Hey {user.email?.split('@')[0] || 'gardener'},
              </h1>
              <p className="mt-2 text-emerald-900/70">
                {plantStatsLabel(displayPlants)} - {wateredCount} watered this week
              </p>
            </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => navigateTo('guide')}
                  className="rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
                >
                  Planting guide
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenBeta('chat')}
                  className="rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
                >
                  Beta test
                </button>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
                >
                Sign out
              </button>
            </div>
          </div>
          <div className="mt-5 grid gap-4 md:grid-cols-3">
            {[
              {
                title: 'Weekly focus',
                body: 'Check moisture before watering and log once per week.',
              },
              {
                title: 'Personalized guides',
                body: 'GPT-4 crafts premium care plans tailored to each plant.',
              },
              {
                title: 'PWA ready',
                body: 'Install on your phone for a native-app feel.',
              },
            ].map((item) => (
              <div
                key={item.title}
                className="rounded-2xl border border-emerald-100 bg-emerald-50/70 px-4 py-3"
              >
                <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                  {item.title}
                </p>
                <p className="mt-2 text-sm text-emerald-900">{item.body}</p>
              </div>
            ))}
          </div>
        </header>

        <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
          <aside className="flex flex-col gap-6">
            <div className="rounded-3xl bg-white/90 p-6 shadow-lg shadow-amber-100">
              <h2 className="font-display text-2xl text-emerald-950">
                Add a new plant
              </h2>
              <p className="mt-2 text-sm text-emerald-900/70">
                We will add it instantly, then generate a detailed care plan and photo.
              </p>
              <form className="mt-4 space-y-4" onSubmit={handleAddPlant}>
                <input
                  type="text"
                  value={newPlantName}
                  onChange={(event) => setNewPlantName(event.target.value)}
                  placeholder="e.g. Monstera deliciosa"
                  className="w-full rounded-2xl border border-emerald-100 bg-white px-4 py-3 text-sm text-emerald-900 shadow-sm focus:border-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-200"
                />
                {newPlantError ? (
                  <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                    {newPlantError}
                  </div>
                ) : null}
                <button
                  type="submit"
                  disabled={newPlantStatus === 'loading'}
                  className="w-full rounded-2xl bg-emerald-900 px-4 py-3 text-sm font-semibold text-emerald-50 shadow-lg shadow-emerald-200 transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-70"
                >
                  {newPlantStatus === 'loading' ? 'Adding plant...' : 'Add plant'}
                </button>
                {newPlantStatus === 'success' ? (
                  <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                    Added to your dashboard.
                  </p>
                ) : null}
              </form>
            </div>

            <div className="rounded-3xl bg-white/80 p-6 shadow-lg shadow-emerald-100">
              <h3 className="text-sm uppercase tracking-[0.3em] text-emerald-600">
                Starter pack
              </h3>
              <p className="mt-2 text-sm text-emerald-900/70">
                {seedStatus === 'loading'
                  ? 'Loading your starter plants...'
                  : seedStatus === 'error'
                    ? 'Starter plants could not load. You can add them manually.'
                    : 'Your first four plants load automatically on first visit.'}
              </p>
              <div className="mt-4 flex flex-wrap gap-2 text-xs text-emerald-800">
                {seedPlants.map((plant) => {
                  const display = splitPlantName(plant.name)
                  return (
                    <button
                      type="button"
                      key={plant.name}
                      onClick={() => handleOpenPlantByName(plant.name)}
                      className="rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-left transition hover:border-emerald-400 hover:bg-emerald-100"
                    >
                      {display.common}
                    </button>
                  )
                })}
              </div>
              <p className="mt-3 text-xs text-emerald-900/60">
                Tip: drop custom photos in public/seed-images to upgrade the
                starter images.
              </p>
            </div>
          </aside>

          <section className="flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-2xl text-emerald-950">
                Your plants
              </h2>
              <span className="text-sm text-emerald-900/70">
                Weekly watering resets every Monday
              </span>
            </div>

            {plantsError ? (
              <div className="rounded-3xl border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-700">
                {plantsError}
              </div>
            ) : null}

            {showPreview ? (
              <div className="rounded-3xl border border-emerald-200 bg-emerald-50/70 px-5 py-4 text-sm text-emerald-900/80">
                Syncing your starter plants to the database...
              </div>
            ) : null}

            {plantsLoading && !showPreview ? (
              <div className="rounded-3xl bg-white/80 px-6 py-10 text-center text-sm text-emerald-900/70 shadow-lg shadow-emerald-100">
                Loading your plants...
              </div>
            ) : null}

            {!plantsLoading && displayPlants.length === 0 ? (
              <div className="rounded-3xl border border-emerald-200 bg-white/80 px-6 py-10 text-center text-sm text-emerald-900/70 shadow-lg shadow-emerald-100">
                Add your first plant to see care cards here.
              </div>
            ) : null}

            <div className="grid gap-5 md:grid-cols-2">
              {displayPlants.map((plant) => {
                const wateredThisWeek = isWateredThisWeek(plant.lastWateredAt)
                const summarySections = getSummarySections(plant)
                const plantTags = getPlantTags(plant)
                const starter = isStarterPlant(plant)
                const plantName = splitPlantName(plant.name || '')
                const actionsDisabled = plant.isPreview
                return (
                  <article
                    key={plant.id}
                    id={`plant-${plant.id}`}
                    className="group overflow-hidden rounded-3xl bg-white/90 shadow-lg shadow-emerald-100 transition hover:-translate-y-1 hover:shadow-2xl"
                  >
                    <div className="relative">
                      <img
                        src={plant.imageUrl || '/plant-placeholder.svg'}
                        alt={plant.imageAlt || plant.name}
                        className="h-44 w-full object-cover"
                        onError={handleImageError}
                        loading="lazy"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-emerald-950/60 via-emerald-950/0 to-transparent" />
                      <div className="absolute left-4 top-4 flex flex-wrap gap-2">
                        {starter ? (
                          <span className="rounded-full bg-emerald-900/90 px-3 py-1 text-xs font-semibold uppercase tracking-[0.2em] text-emerald-50">
                            Starter
                          </span>
                        ) : null}
                        {plant.pinned ? (
                          <span className="rounded-full bg-amber-200/90 px-3 py-1 text-xs font-semibold uppercase tracking-[0.2em] text-amber-900">
                            Pinned
                          </span>
                        ) : null}
                        {actionsDisabled ? (
                          <span className="rounded-full bg-white/90 px-3 py-1 text-xs font-semibold text-emerald-900">
                            Syncing
                          </span>
                        ) : null}
                        {plant.environment ? (
                          <span className="rounded-full bg-white/90 px-3 py-1 text-xs font-semibold text-emerald-900">
                            {plant.environment}
                          </span>
                        ) : null}
                      </div>
                      <div className="absolute bottom-4 left-4">
                        <p className="text-xs uppercase tracking-[0.35em] text-emerald-100/80">
                          Quick guide
                        </p>
                        <h3 className="font-display text-xl text-white">
                          {plantName.common}
                        </h3>
                        {plantName.scientific ? (
                          <p className="text-xs uppercase tracking-[0.3em] text-emerald-100/80">
                            {plantName.scientific}
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <div className="space-y-4 p-5">
                      {plantTags.length ? (
                        <div className="flex flex-wrap gap-2">
                          {plantTags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded-full border border-emerald-100 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {summarySections.length ? (
                        <div className="grid gap-3 sm:grid-cols-2">
                          {summarySections.map((section, index) => (
                            <div
                              key={`${section.label}-${index}`}
                              className="rounded-2xl border border-emerald-100 bg-emerald-50/70 px-3 py-2"
                            >
                              <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                                {section.label}
                              </p>
                              <p className="mt-1 text-sm text-emerald-900">
                                {section.value}
                              </p>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="text-sm text-emerald-900/70">
                          Care guide is generating. Open the full plan for
                          detailed guidance.
                        </p>
                      )}

                      <div className="rounded-2xl border border-emerald-100 bg-emerald-50/60 px-4 py-3">
                        <div className="flex items-center justify-between">
                          <div>
                            <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                              Watered
                            </p>
                            <p className="text-sm text-emerald-900">
                              {wateredThisWeek
                                ? `Yes - ${formatDate(plant.lastWateredAt)}`
                                : 'Not this week'}
                            </p>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={wateredThisWeek}
                            onClick={() => handleToggleWatered(plant)}
                            disabled={wateredUpdatingId === plant.id || actionsDisabled}
                            className={`relative inline-flex h-7 w-12 items-center rounded-full transition ${
                              wateredThisWeek ? 'bg-emerald-600' : 'bg-emerald-200'
                            } ${
                              wateredUpdatingId === plant.id || actionsDisabled
                                ? 'opacity-60'
                                : ''
                            }`}
                          >
                            <span
                              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                                wateredThisWeek ? 'translate-x-6' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleToggleWatered(plant)}
                          disabled={wateredUpdatingId === plant.id || actionsDisabled}
                          className="mt-3 w-full rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-70"
                        >
                          {wateredThisWeek ? 'Reset watering' : 'Mark as watered'}
                        </button>
                      </div>

                      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex flex-wrap gap-3">
                          <button
                            type="button"
                            onClick={() => setActivePlantId(plant.id)}
                            className="rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
                          >
                            View full care plan
                          </button>
                          <button
                            type="button"
                            onClick={() => handleTogglePin(plant)}
                            disabled={
                              pinUpdatingId === plant.id || actionsDisabled || deleteUpdatingId === plant.id
                            }
                            className="rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-70"
                          >
                            {plant.pinned ? 'Pinned' : 'Pin plant'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemovePlant(plant)}
                            disabled={deleteUpdatingId === plant.id || actionsDisabled}
                            className="rounded-2xl border border-rose-200 px-4 py-2 text-sm font-semibold text-rose-600 transition hover:border-rose-300 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-70"
                          >
                            Remove
                          </button>
                        </div>
                        <span className="text-xs uppercase tracking-[0.3em] text-emerald-500">
                          {plant.careDetails?.sections?.length
                            ? 'Full plan ready'
                            : 'Full plan on demand'}
                        </span>
                      </div>

                      {plant.imageAttribution?.source === 'Unsplash' &&
                      plant.imageAttribution?.photographer ? (
                        <p className="text-xs text-emerald-900/60">
                          Photo by{' '}
                          {plant.imageAttribution.photographerUrl ? (
                            <a
                              href={plant.imageAttribution.photographerUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="font-semibold text-emerald-800"
                            >
                              {plant.imageAttribution.photographer}
                            </a>
                          ) : (
                            <span className="font-semibold">
                              {plant.imageAttribution.photographer}
                            </span>
                          )}{' '}
                          on Unsplash
                        </p>
                      ) : plant.imageAttribution?.source === 'OpenAI' ? (
                        <p className="text-xs text-emerald-900/60">
                          Generated with OpenAI
                        </p>
                      ) : null}
                    </div>
                  </article>
                )
              })}
            </div>
          </section>
        </div>
      </div>

      {footer}
      {activePlant ? (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-emerald-950/40 px-4 py-6 sm:items-center sm:py-8"
          role="dialog"
          aria-modal="true"
        >
          <div className="relative w-full max-w-5xl rounded-3xl bg-white shadow-2xl max-h-[92vh] overflow-y-auto">
            <div className="relative">
              <img
                src={activePlant.imageUrl || '/plant-placeholder.svg'}
                alt={activePlant.imageAlt || activePlant.name}
                className="h-48 w-full object-cover sm:h-56"
                onError={handleImageError}
              />
              <div className="absolute inset-0 bg-gradient-to-t from-emerald-950/70 via-emerald-950/0 to-transparent" />
              <button
                type="button"
                onClick={() => setActivePlantId('')}
                className="absolute right-4 top-4 rounded-full bg-white/90 px-4 py-2 text-xs font-semibold uppercase tracking-[0.3em] text-emerald-900"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => handleTogglePin(activePlant)}
                disabled={
                  pinUpdatingId === activePlant.id ||
                  deleteUpdatingId === activePlant.id ||
                  activePlant.isPreview
                }
                className="absolute right-28 top-4 rounded-full bg-white/90 px-4 py-2 text-xs font-semibold uppercase tracking-[0.3em] text-emerald-900 transition disabled:cursor-not-allowed disabled:opacity-70"
              >
                {activePlant.pinned ? 'Pinned' : 'Pin plant'}
              </button>
              <button
                type="button"
                onClick={() => handleRemovePlant(activePlant)}
                disabled={deleteUpdatingId === activePlant.id || activePlant.isPreview}
                className="absolute right-48 top-4 rounded-full bg-white/90 px-4 py-2 text-xs font-semibold uppercase tracking-[0.3em] text-rose-600 transition disabled:cursor-not-allowed disabled:opacity-70"
              >
                Remove
              </button>
              <div className="absolute bottom-4 left-6 right-6">
                <p className="text-xs uppercase tracking-[0.35em] text-emerald-100/80">
                  Care plan
                </p>
                <h2 className="font-display text-3xl text-white">
                  {activePlantName.common}
                </h2>
                {activePlantName.scientific ? (
                  <p className="text-xs uppercase tracking-[0.35em] text-emerald-100/80">
                    {activePlantName.scientific}
                  </p>
                ) : null}
                <p className="mt-2 max-w-2xl text-sm text-emerald-50/80">
                  {detailOverview}
                </p>
              </div>
            </div>

            <div className="grid gap-6 p-6 lg:grid-cols-[1.2fr_0.8fr]">
              <div>
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-2xl text-emerald-950">
                    Full care details
                  </h3>
                  <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs uppercase tracking-[0.3em] text-emerald-700">
                    {activePlant.isPreview
                      ? 'Syncing'
                      : detailStatus === 'loading'
                        ? 'Generating'
                        : 'Premium guide'}
                  </span>
                </div>

                {detailError ? (
                  <div className="mt-4 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                    {detailError}
                  </div>
                ) : null}

                {detailStatus === 'loading' ? (
                  <div className="mt-4 rounded-2xl border border-emerald-100 bg-emerald-50/70 px-4 py-3 text-sm text-emerald-900/70">
                    Building a high-detail care plan with GPT-4. This may take a
                    moment.
                  </div>
                ) : null}

                {detailSections.length ? (
                  <div className="mt-4 grid gap-4 sm:grid-cols-2">
                    {detailSections.map((section, index) => (
                      <div
                        key={`${section.label}-${index}`}
                        className="rounded-2xl border border-emerald-100 bg-emerald-50/70 px-4 py-3"
                      >
                        <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                          {section.label}
                        </p>
                        <p className="mt-2 text-sm text-emerald-900">
                          {section.value}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="mt-4 text-sm text-emerald-900/70">
                    OpenAI details will appear here once generated.
                  </p>
                )}
              </div>

              <aside className="space-y-4">
                <div className="rounded-3xl border border-emerald-100 bg-white/80 p-5 shadow-lg shadow-emerald-100">
                  <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                    Weekly watering
                  </p>
                  <p className="mt-2 text-sm text-emerald-900">
                    {activeWateredThisWeek
                      ? `Yes - ${formatDate(activePlant.lastWateredAt)}`
                      : 'Not this week'}
                  </p>
                  <button
                    type="button"
                    onClick={() => handleToggleWatered(activePlant)}
                    disabled={wateredUpdatingId === activePlant.id || activePlant.isPreview}
                    className="mt-3 w-full rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-70"
                  >
                    {activePlant.isPreview
                      ? 'Syncing to database...'
                      : activeWateredThisWeek
                        ? 'Reset watering'
                        : 'Mark as watered'}
                  </button>
                </div>

                <div className="rounded-3xl border border-emerald-100 bg-white/80 p-5 shadow-lg shadow-emerald-100">
                  <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                    Care tips
                  </p>
                  {detailTips.length ? (
                    <ul className="mt-3 space-y-2 text-sm text-emerald-900">
                      {detailTips.map((tip) => (
                        <li key={tip}>{tip}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-3 text-sm text-emerald-900/70">
                      Tips will appear once the plan is generated.
                    </p>
                  )}
                </div>

                <div className="rounded-3xl border border-emerald-100 bg-white/80 p-5 shadow-lg shadow-emerald-100">
                  <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                    Also called
                  </p>
                  {detailLocalNames.length ? (
                    <ul className="mt-3 space-y-2 text-sm text-emerald-900">
                      {detailLocalNames.slice(0, 6).map((item) => {
                        const label = item.region
                          ? `${item.language} (${item.region})`
                          : item.language
                        const value = item.transliteration
                          ? `${item.name} (${item.transliteration})`
                          : item.name
                        return (
                          <li key={`${label}-${value}`}>
                            <span className="font-semibold">{label}:</span> {value}
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="mt-3 text-sm text-emerald-900/70">
                      Local names will appear once generated.
                    </p>
                  )}
                </div>

                {activePlant.imageAttribution?.source === 'Unsplash' &&
                activePlant.imageAttribution?.photographer ? (
                  <div className="rounded-3xl border border-emerald-100 bg-white/80 p-5 shadow-lg shadow-emerald-100">
                    <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                      Image credit
                    </p>
                    <p className="mt-3 text-sm text-emerald-900/70">
                      Photo by{' '}
                      {activePlant.imageAttribution.photographerUrl ? (
                        <a
                          href={activePlant.imageAttribution.photographerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="font-semibold text-emerald-800"
                        >
                          {activePlant.imageAttribution.photographer}
                        </a>
                      ) : (
                        <span className="font-semibold">
                          {activePlant.imageAttribution.photographer}
                        </span>
                      )}{' '}
                      on Unsplash
                    </p>
                  </div>
                ) : activePlant.imageAttribution?.source === 'OpenAI' ? (
                  <div className="rounded-3xl border border-emerald-100 bg-white/80 p-5 shadow-lg shadow-emerald-100">
                    <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                      Image credit
                    </p>
                    <p className="mt-3 text-sm text-emerald-900/70">
                      Generated with OpenAI
                    </p>
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={() => setActivePlantId('')}
                  className="w-full rounded-2xl border border-emerald-200 px-4 py-2 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50 sm:hidden"
                >
                  Close
                </button>
              </aside>
            </div>
          </div>
        </div>
      ) : null}
      {betaModal}
    </div>
  )
}

export default App

const GuideScreen = ({ user, onBack, footer }) => (
  <div className="min-h-screen px-4 py-10">
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <header className="rounded-3xl bg-white/80 p-6 shadow-lg shadow-emerald-100 backdrop-blur">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div>
            <p className="text-xs uppercase tracking-[0.4em] text-emerald-700">
              PlantCarePal Guide
            </p>
            <h1 className="font-display text-3xl text-emerald-950 md:text-4xl">
              Planting playbook for calmer, healthier growth.
            </h1>
            <p className="mt-2 max-w-2xl text-sm text-emerald-900/70">
              A simple system to keep every plant on track - light, water,
              humidity, and a weekly rhythm that scales with your collection.
            </p>
          </div>
          <button
            type="button"
            onClick={onBack}
            className="rounded-2xl border border-emerald-200 px-5 py-3 text-sm font-semibold text-emerald-900 transition hover:border-emerald-400 hover:bg-emerald-50"
          >
            {user ? 'Back to dashboard' : 'Back to sign in'}
          </button>
        </div>
      </header>

      <section className="grid gap-5 lg:grid-cols-[1.1fr_0.9fr]">
        <div className="rounded-3xl bg-white/90 p-6 shadow-lg shadow-amber-100">
          <h2 className="font-display text-2xl text-emerald-950">
            The four pillars
          </h2>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {[
              {
                title: 'Light mapping',
                body: 'Group plants by light zones. Bright indirect, medium indirect, and low light should each have a dedicated spot.',
              },
              {
                title: 'Water rhythm',
                body: 'Water on a weekly cadence, but only when the top soil feels dry. Record once per week.',
              },
              {
                title: 'Humidity strategy',
                body: 'Cluster humidity lovers together and run a humidifier during dry seasons.',
              },
              {
                title: 'Soil + drainage',
                body: 'Use airy mixes and pots with drainage. Avoid letting roots sit in water.',
              },
            ].map((item) => (
              <div
                key={item.title}
                className="rounded-2xl border border-emerald-100 bg-emerald-50/70 p-4"
              >
                <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
                  {item.title}
                </p>
                <p className="mt-2 text-sm text-emerald-900">{item.body}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-3xl bg-white/80 p-6 shadow-lg shadow-emerald-100">
          <h3 className="font-display text-xl text-emerald-950">
            Weekly care plan
          </h3>
          <ol className="mt-4 space-y-3 text-sm text-emerald-900/80">
            <li>
              Monday: check soil moisture and log watering for dry pots.
            </li>
            <li>Wednesday: rotate pots and wipe leaves for dust.</li>
            <li>Friday: mist humidity lovers, top up pebble trays.</li>
            <li>Sunday: quick pest scan, prune yellowing leaves.</li>
          </ol>
          <div className="mt-5 rounded-2xl border border-emerald-100 bg-emerald-50/70 px-4 py-3 text-xs uppercase tracking-[0.3em] text-emerald-600">
            Keep the rhythm, let the data guide the details.
          </div>
        </div>
      </section>

      <section className="grid gap-5 lg:grid-cols-3">
        {[
          {
            title: 'Common risks',
            items: [
              'Overwatering: leaves yellow, soil soggy, roots mushy.',
              'Underwatering: crispy edges, drooping leaves.',
              'Low humidity: brown tips on tropical plants.',
            ],
          },
          {
            title: 'Seasonal shifts',
            items: [
              'Spring: ramp up watering and fertilizing.',
              'Summer: watch for sun scorch and pests.',
              'Winter: reduce watering, protect from drafts.',
            ],
          },
          {
            title: 'Collection strategy',
            items: [
              'Cluster plants with similar needs.',
              'Label care zones in your home.',
              'Review the dashboard once per week.',
            ],
          },
        ].map((card) => (
          <div
            key={card.title}
            className="rounded-3xl bg-white/90 p-6 shadow-lg shadow-emerald-100"
          >
            <p className="text-xs uppercase tracking-[0.3em] text-emerald-600">
              {card.title}
            </p>
            <ul className="mt-4 space-y-2 text-sm text-emerald-900/80">
              {card.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      <section className="rounded-3xl bg-white/85 p-6 shadow-lg shadow-amber-100">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <h3 className="font-display text-2xl text-emerald-950">
            Pro tips to scale your garden
          </h3>
          <span className="rounded-full bg-emerald-900 px-4 py-2 text-xs uppercase tracking-[0.3em] text-emerald-50">
            Consistency wins
          </span>
        </div>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {[
            'Set a recurring reminder to log watering in PlantCarePal.',
            'Use filtered water for sensitive plants (calathea, peace lily).',
            'Keep notes on what works - adjust seasonally.',
            'Group plants on trays to keep humidity levels higher.',
          ].map((tip) => (
            <div
              key={tip}
              className="rounded-2xl border border-emerald-100 bg-emerald-50/70 px-4 py-3 text-sm text-emerald-900"
            >
              {tip}
            </div>
          ))}
        </div>
          </section>
    </div>
    {footer}
  </div>
)
