/**
 * dsh-izanami-kai — 浏览器（client）半侧
 *
 * 只做一件事：给插件塞一块设置面板，挂两处：
 *   ① 插件中心 → 本组合包详情页（`plugins.bundle.config`，键 = 包名）
 *   ② 头像 → 设置 → 左侧导航「伊邪那美·解」（`settings.section`）
 *
 * 阈值存在宿主侧的 `Config` 里（schemastery），这里通过官方的
 * `ctx.configForms` 通道读写，不自己碰配置文件。
 *
 * 界面崩了只影响这一页：拦截逻辑是另一次加载（index.js），照跑。
 */

window.__ModuleLoader__.load({
  id: 'dsh-izanami-kai',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    'use strict'

    var React = require('react')
    var h = React.createElement

    var NS = 'dsh-izanami-kai'
    var inject = ['slots', 'configForms']

    var styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 16, padding: '4px 0', maxWidth: 560 },
      intro: { margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
      text: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
      name: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
      hint: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: 84,
        padding: '6px 8px',
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 8,
      },
      footer: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
      button: function (busy) {
        return {
          padding: '6px 16px',
          fontSize: 13,
          cursor: busy ? 'default' : 'pointer',
          color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: 8,
          opacity: busy ? 0.5 : 1,
        }
      },
      note: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      error: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      empty: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
    }

    function readInt(snapshot, field, fallback) {
      var value = snapshot && snapshot.value
      if (value && typeof value[field] === 'number') return value[field]
      return fallback
    }

    function Panel(props) {
      var form = props.form
      var repeatState = React.useState(2)
      var stopState = React.useState(5)
      var repeatLimit = repeatState[0]
      var setRepeatLimit = repeatState[1]
      var stopLimit = stopState[0]
      var setStopLimit = stopState[1]
      var statusState = React.useState('loading')
      var status = statusState[0]
      var setStatus = statusState[1]
      var noteState = React.useState('')
      var note = noteState[0]
      var setNote = noteState[1]
      var busyState = React.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]

      React.useEffect(function () {
        if (!form) return
        function sync() {
          var snapshot = form.getSnapshot()
          setStatus(snapshot.status)
          if (snapshot.status === 'ready') {
            setRepeatLimit(readInt(snapshot, 'repeatLimit', 2))
            setStopLimit(readInt(snapshot, 'stopLimit', 5))
          }
        }
        sync()
        return form.subscribe(sync)
      }, [form])

      if (!form) {
        return h('div', { style: styles.wrap },
          h('p', { style: styles.empty }, '这个插件的配置通道还没接上，稍后刷新一下页面再试。'))
      }

      if (status === 'loading') {
        return h('div', { style: styles.wrap },
          h('p', { style: styles.empty }, '正在读取配置…'))
      }
      if (status === 'unavailable') {
        return h('div', { style: styles.wrap },
          h('p', { style: styles.empty }, '这个插件的配置没注册成可编辑的，宿主没有暴露出来。'))
      }

      function save() {
        var nextRepeat = Math.min(5, Math.max(2, Math.round(Number(repeatLimit) || 2)))
        var nextStop = Math.min(9, Math.max(3, Math.round(Number(stopLimit) || 5)))
        if (nextStop <= nextRepeat) {
          setNote('收束上限必须比开始拦下的次数大。')
          return
        }
        setBusy(true)
        setNote('')
        Promise.resolve()
          .then(function () { return form.set('repeatLimit', nextRepeat) })
          .then(function () { return form.set('stopLimit', nextStop) })
          .then(function () {
            setRepeatLimit(nextRepeat)
            setStopLimit(nextStop)
            setNote('已保存，下一句话就按新的阈值来。')
          })
          .catch(function (error) {
            setNote('保存失败：' + (error && error.message ? error.message : String(error)))
          })
          .then(function () { setBusy(false) })
      }

      return h('div', { style: styles.wrap },
        h('p', { style: styles.intro }, '同一条调用（同工具、同参数）连着来时，第二次起不再真的执行，把一句说明当结果回给模型。'),
        h('div', { style: styles.row },
          h('div', { style: styles.text },
            h('span', { style: styles.name }, '第几次开始拦下'),
            h('span', { style: styles.hint }, '2 到 5；调小更早刹车'),
          ),
          h('input', {
            type: 'number', min: 2, max: 5, step: 1, value: repeatLimit,
            style: styles.input, disabled: busy,
            onChange: function (event) { setRepeatLimit(Number(event.target.value)) },
          }),
        ),
        h('div', { style: styles.row },
          h('div', { style: styles.text },
            h('span', { style: styles.name }, '第几次收束本轮'),
            h('span', { style: styles.hint }, '3 到 9，且必须比上面那个大'),
          ),
          h('input', {
            type: 'number', min: 3, max: 9, step: 1, value: stopLimit,
            style: styles.input, disabled: busy,
            onChange: function (event) { setStopLimit(Number(event.target.value)) },
          }),
        ),
        h('div', { style: styles.footer },
          h('button', { type: 'button', style: styles.button(busy), disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
          note !== '' && h('span', { style: note.indexOf('已保存') === 0 ? styles.note : styles.error }, note),
        ),
      )
    }

    function apply(ctx) {
      var render = function () {
        return h(Panel, { form: ctx.configForms.get(NS) })
      }
      ctx.slots.inject('plugins.bundle.config', function () {
        return ctx.slots.register({ name: 'plugins.bundle.config', key: NS }, render)
      })
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: NS,
          order: 60,
          label: function () { return '伊邪那美·解' },
        }, render)
      })
    }

    module.exports = { apply: apply, inject: inject }
    return module.exports
  },
})
