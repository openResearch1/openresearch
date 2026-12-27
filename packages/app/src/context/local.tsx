import { createStore } from "solid-js/store"
import { batch, createEffect, createMemo, untrack } from "solid-js"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { useSDK } from "./sdk"
import { useSync } from "./sync"
import { base64Encode } from "@opencode-ai/util/encode"
import { useProviders } from "@/hooks/use-providers"
import { useModels } from "@/context/models"
import { useSessionTabs } from "@/context/session-tabs"
import { useSessionView } from "@/context/session-view"
import type { SessionSelection } from "@/utils/session-tabs"
import { cycleModelVariant, getConfiguredAgentVariant, resolveModelVariant } from "./model-variant"

export type ModelKey = { providerID: string; modelID: string }

export const { use: useLocal, provider: LocalProvider } = createSimpleContext({
  name: "Local",
  init: () => {
    const sdk = useSDK()
    const sync = useSync()
    const tabs = useSessionTabs()
    const view = useSessionView()
    const scoped = !!tabs && !!view
    const [store, setStore] = createStore<SessionSelection>({ model: {}, variant: {}, initialized: false })
    const selection = () => (scoped ? (tabs.selection(view.id) ?? store) : store)
    const update = (value: Partial<SessionSelection>) => {
      if (scoped) return tabs.setSelection(view.id, value)
      setStore(value)
    }
    const providers = useProviders()
    const connected = createMemo(() => new Set(providers.connected().map((provider) => provider.id)))

    function isModelValid(model: ModelKey) {
      const provider = providers.all().find((x) => x.id === model.providerID)
      return !!provider?.models[model.modelID] && connected().has(model.providerID)
    }

    function getFirstValidModel(...modelFns: (() => ModelKey | undefined)[]) {
      for (const modelFn of modelFns) {
        const model = modelFn()
        if (!model) continue
        if (isModelValid(model)) return model
      }
    }

    let setModel: (model: ModelKey | undefined, options?: { recent?: boolean }) => void = () => undefined

    const agent = (() => {
      const list = createMemo(() => sync.data.agent.filter((x) => x.mode !== "subagent" && !x.hidden))
      return {
        list,
        current() {
          const available = list()
          if (available.length === 0) return undefined
          return available.find((x) => x.name === selection().agent) ?? available[0]
        },
        set(name: string | undefined) {
          const available = list()
          if (available.length === 0) {
            update({ agent: undefined })
            return
          }
          const match = name ? available.find((x) => x.name === name) : undefined
          const value = match ?? available[0]
          if (!value) return
          update({ agent: value.name })
          if (!value.model) return
          setModel({
            providerID: value.model.providerID,
            modelID: value.model.modelID,
          })
          if (value.variant && isModelValid(value.model)) model.variant.set(value.variant)
        },
        move(direction: 1 | -1) {
          const available = list()
          if (available.length === 0) {
            update({ agent: undefined })
            return
          }
          let next = available.findIndex((x) => x.name === selection().agent) + direction
          if (next < 0) next = available.length - 1
          if (next >= available.length) next = 0
          const value = available[next]
          if (!value) return
          update({ agent: value.name })
          if (!value.model) return
          setModel({
            providerID: value.model.providerID,
            modelID: value.model.modelID,
          })
          if (value.variant && isModelValid(value.model)) model.variant.set(value.variant)
        },
      }
    })()

    const model = (() => {
      const models = useModels()

      const resolveConfigured = () => {
        if (!sync.data.config.model) return
        const [providerID, modelID] = sync.data.config.model.split("/")
        const key = { providerID, modelID }
        if (isModelValid(key)) return key
      }

      const resolveRecent = () => {
        for (const item of models.recent.list()) {
          if (isModelValid(item)) return item
        }
      }

      const resolveDefault = () => {
        const defaults = providers.default()
        for (const provider of providers.connected()) {
          const configured = defaults[provider.id]
          if (configured) {
            const key = { providerID: provider.id, modelID: configured }
            if (isModelValid(key)) return key
          }

          const first = Object.values(provider.models)[0]
          if (!first) continue
          const key = { providerID: provider.id, modelID: first.id }
          if (isModelValid(key)) return key
        }
      }

      const fallbackModel = createMemo<ModelKey | undefined>(() => {
        return resolveConfigured() ?? resolveRecent() ?? resolveDefault()
      })

      const current = createMemo(() => {
        const a = agent.current()
        if (!a) return undefined
        const key = getFirstValidModel(
          () => selection().model[a.name],
          () => a.model,
          fallbackModel,
        )
        if (!key) return undefined
        return models.find(key)
      })

      const recent = createMemo(() => models.recent.list().map(models.find).filter(Boolean))

      const cycle = (direction: 1 | -1) => {
        const recentList = recent()
        const currentModel = current()
        if (!currentModel) return

        const index = recentList.findIndex(
          (x) => x?.provider.id === currentModel.provider.id && x?.id === currentModel.id,
        )
        if (index === -1) return

        let next = index + direction
        if (next < 0) next = recentList.length - 1
        if (next >= recentList.length) next = 0

        const val = recentList[next]
        if (!val) return

        model.set({
          providerID: val.provider.id,
          modelID: val.id,
        })
      }

      const set = (model: ModelKey | undefined, options?: { recent?: boolean }) => {
        batch(() => {
          const currentAgent = agent.current()
          const next = model ?? fallbackModel()
          if (currentAgent && next) {
            update({ model: { ...selection().model, [currentAgent.name]: next }, initialized: true })
          }
          if (model) models.setVisibility(model, true)
          if (options?.recent && model) models.recent.push(model)
        })
      }

      setModel = set

      createEffect(() => {
        if (!scoped || !models.ready()) return
        const a = agent.current()
        const m = current()
        if (!a || !m) return
        untrack(() => {
          const key = `${m.provider.id}/${m.id}`
          // Recents are shared picker preferences, never a live selection for an existing tab.
          const model = selection().model[a.name]
          if (!model || !isModelValid(model)) {
            update({ model: { ...selection().model, [a.name]: { providerID: m.provider.id, modelID: m.id } } })
          }
          if (!(key in selection().variant)) {
            update({
              variant: {
                ...selection().variant,
                [key]: models.variant.get({ providerID: m.provider.id, modelID: m.id }) ?? null,
              },
            })
          }
        })
      })

      return {
        ready: models.ready,
        initialized: () => scoped && selection().initialized,
        current,
        recent,
        list: models.list,
        cycle,
        set,
        visible(model: ModelKey) {
          return models.visible(model)
        },
        setVisibility(model: ModelKey, visible: boolean) {
          models.setVisibility(model, visible)
        },
        variant: {
          configured() {
            const a = agent.current()
            const m = current()
            if (!a || !m) return undefined
            return getConfiguredAgentVariant({
              agent: { model: a.model, variant: a.variant },
              model: { providerID: m.provider.id, modelID: m.id, variants: m.variants },
            })
          },
          selected() {
            const m = current()
            if (!m) return undefined
            if (scoped) return selection().variant[`${m.provider.id}/${m.id}`] ?? undefined
            return models.variant.get({ providerID: m.provider.id, modelID: m.id })
          },
          current() {
            return resolveModelVariant({
              variants: this.list(),
              selected: this.selected(),
              configured: this.configured(),
            })
          },
          list() {
            const m = current()
            if (!m) return []
            if (!m.variants) return []
            return Object.keys(m.variants)
          },
          set(value: string | undefined) {
            const m = current()
            if (!m) return
            if (scoped) {
              update({
                variant: { ...selection().variant, [`${m.provider.id}/${m.id}`]: value ?? null },
                initialized: true,
              })
              return
            }
            models.variant.set({ providerID: m.provider.id, modelID: m.id }, value)
          },
          cycle() {
            const variants = this.list()
            if (variants.length === 0) return
            this.set(
              cycleModelVariant({
                variants,
                selected: this.selected(),
                configured: this.configured(),
              }),
            )
          },
        },
        fast: {
          available() {
            const m = current()
            if (!m) return false
            return m.capabilities.fast === true
          },
          enabled() {
            return models.fast.get()
          },
          toggle() {
            models.fast.set(!models.fast.get())
          },
        },
      }
    })()

    const result = {
      slug: createMemo(() => base64Encode(sdk.directory)),
      model,
      agent,
    }
    return result
  },
})
