import { createHero3DStudio } from './hero-3d-studio.js';
import {
  deriveProjectStatusLabel,
  deriveStageDisplayLabel,
  formatFullTime,
  isProjectClosed,
} from './state.js';
import { STARTER_TEMPLATES } from './templates.js';

function setText(root, selector, value) {
  const element = root.querySelector(selector);
  if (element) element.textContent = value;
  return element;
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function normalizeCaseId(value) {
  return String(value ?? '').trim();
}

export function truncateProjectTitle(title, maxChars = 16) {
  const clean = String(title || '').trim();
  if (!clean) return '最近项目';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(4, maxChars - 1)).trimEnd()}…`;
}

export function selectReturningUserState({
  me = null,
  projects = [],
  rememberedProjectId = null,
  maxRecent = 4,
} = {}) {
  if (!me?.authenticated || !Array.isArray(projects) || projects.length === 0) {
    return {
      isReturningUser: false,
      latestProject: null,
      recentProjects: [],
      totalCount: 0,
    };
  }

  const resumable = projects.filter((p) => p && p.id && !p.purgedAt);
  if (resumable.length === 0) {
    return {
      isReturningUser: false,
      latestProject: null,
      recentProjects: [],
      totalCount: 0,
    };
  }

  const byRecency = [...resumable].sort((a, b) => {
    const aClosed = isProjectClosed(a) ? 1 : 0;
    const bClosed = isProjectClosed(b) ? 1 : 0;
    if (aClosed !== bClosed) return aClosed - bClosed;
    return String(b.updatedAt || b.createdAt || '').localeCompare(
      String(a.updatedAt || a.createdAt || ''),
    );
  });

  const remembered =
    rememberedProjectId &&
    byRecency.find((p) => p.id === rememberedProjectId && !isProjectClosed(p));
  const latestProject = remembered || byRecency[0] || null;

  const recentProjects = latestProject
    ? [latestProject, ...byRecency.filter((p) => p.id !== latestProject.id)].slice(0, maxRecent)
    : byRecency.slice(0, maxRecent);

  return {
    isReturningUser: Boolean(latestProject),
    latestProject,
    recentProjects,
    totalCount: resumable.length,
  };
}

export function createStorefrontController({
  onStartProject,
  onEnterWorkroom,
  onResumeProject,
  onUseCaseTemplate,
} = {}) {
  const doc = document;
  const body = doc.body;
  const storefront = doc.querySelector('#layer-storefront');
  const app = doc.querySelector('#app');
  const stage = doc.querySelector('#hero-teamwork-stage');
  const hero3d = stage ? createHero3DStudio(stage, { beatDurationMs: 4800 }) : null;
  const listeners = [];
  let activeCase = null;
  let lastModalFocus = null;
  let filter = 'all';
  let latestResumeProjectId = null;

  const listen = (element, event, handler, options) => {
    if (!element) return;
    element.addEventListener(event, handler, options);
    listeners.push(() => element.removeEventListener(event, handler, options));
  };

  const bindClick = (selector, callback) => {
    for (const element of doc.querySelectorAll(selector)) {
      listen(element, 'click', (event) => {
        if (element.matches('a[href^="#"]')) event.preventDefault();
        callback(event);
      });
    }
  };

  function showStorefront({ preserveScroll = false } = {}) {
    if (storefront) storefront.classList.remove('hidden');
    if (app) app.classList.add('hidden');
    body?.classList.remove('is-workroom-mode');
    hero3d?.resume();
    requestAnimationFrame(() => hero3d?.resize());
    if (!preserveScroll) window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function showWorkroom() {
    hero3d?.pause();
    if (storefront) storefront.classList.add('hidden');
    if (app) app.classList.remove('hidden');
    body?.classList.add('is-workroom-mode');
  }

  function openCaseModal(caseId) {
    const target = STARTER_TEMPLATES.find((item) => item.id === normalizeCaseId(caseId));
    const modal = doc.querySelector('#case-modal');
    if (!target || !modal) return false;

    activeCase = target;
    lastModalFocus = doc.activeElement;
    const cover = doc.querySelector('#case-modal-cover');
    if (cover) {
      if (cover instanceof HTMLImageElement) {
        cover.src = target.cover;
        cover.alt = target.title;
      } else {
        cover.style.backgroundImage = `url("${target.cover}")`;
        cover.setAttribute('role', 'img');
        cover.setAttribute('aria-label', target.title);
      }
      cover.classList.remove('ratio-4-5', 'ratio-16-11', 'ratio-3-4', 'ratio-4-3', 'ratio-5-4');
      cover.classList.add(target.ratio);
    }
    setText(doc, '#case-modal-category', target.category);
    setText(doc, '#case-modal-title', target.title);
    setText(
      doc,
      '#case-modal-footer-note',
      `点击后右侧立即展开《${target.filename}》（${target.versionLabel}），专属顾问直接引导你补齐信息并逐章替换为正式稿。`,
    );

    const useBtn = doc.querySelector('#btn-case-use-template');
    if (useBtn) {
      useBtn.textContent = '以此范本开始定制';
    }

    const stats = doc.querySelector('#case-modal-stats');
    if (stats) {
      stats.replaceChildren();
      const statRows = [
        ['协同规模', target.stats.agents],
        ['质检拦截', target.stats.caught],
        ['交付周期', target.stats.cycle],
        ['成稿体量', target.stats.volume],
      ];
      statRows.forEach(([label, value]) => {
        const cell = makeElement('div', 'case-stat');
        cell.append(
          makeElement('span', 'case-stat-label', label),
          makeElement('span', 'case-stat-value', value),
        );
        stats.append(cell);
      });
    }

    const outline = doc.querySelector('#case-modal-outline');
    if (outline) {
      const ul = makeElement('ul');
      target.outline.forEach((item) => {
        const li = makeElement('li');
        const m = item.match(/^(.+?)（([^）]+)）$/);
        if (m) {
          li.append(makeElement('span', '', m[1]), makeElement('span', '', m[2]));
        } else {
          li.append(makeElement('span', '', item));
        }
        ul.append(li);
      });
      outline.replaceChildren(ul);
    }

    const excerpt = doc.querySelector('#case-modal-excerpt');
    if (excerpt) {
      excerpt.replaceChildren(
        makeElement('h4', '', target.excerpt.heading),
        makeElement('p', '', target.excerpt.body),
      );
    }

    const trail = doc.querySelector('#case-modal-trail');
    if (trail) {
      const ul = makeElement('ul');
      target.trail.forEach((entry) => {
        const row = makeElement('li', 'case-modal-trail-entry');
        row.append(
          makeElement('strong', 'case-trail-role', `${entry.role} · ${entry.action}`),
          makeElement('span', 'case-trail-detail', entry.detail),
        );
        ul.append(row);
      });
      trail.replaceChildren(ul);
    }

    const files = doc.querySelector('#case-modal-files');
    if (files) {
      const ul = makeElement('ul');
      target.files.forEach((file) => {
        const row = makeElement('li', 'case-modal-file');
        row.append(
          makeElement('span', 'case-modal-file-name', file.name),
          makeElement('span', 'case-modal-file-meta', `${file.role} · ${file.size}`),
        );
        ul.append(row);
      });
      files.replaceChildren(ul);
    }

    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    modal.setAttribute('role', modal.getAttribute('role') || 'dialog');
    modal.setAttribute('aria-modal', 'true');
    doc.querySelector('#btn-close-case-modal')?.focus();
    return true;
  }

  function closeCaseModal() {
    const modal = doc.querySelector('#case-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    activeCase = null;
    if (lastModalFocus?.isConnected && typeof lastModalFocus.focus === 'function') {
      lastModalFocus.focus();
    }
    lastModalFocus = null;
  }

  function renderGallery() {
    const grid = doc.querySelector('#cosmos-grid');
    if (!grid) return;
    const matching =
      filter === 'all'
        ? STARTER_TEMPLATES
        : STARTER_TEMPLATES.filter((item) => item.categoryKey === filter);
    const desktop = window.matchMedia('(min-width: 1024px)').matches;
    const medium = window.matchMedia('(min-width: 680px)').matches;
    const columnCount = desktop ? 3 : medium ? 2 : 1;
    const columns = Array.from({ length: columnCount }, () => []);

    if (desktop && filter === 'all') {
      STARTER_TEMPLATES.forEach((item) => columns[item.column].push(item));
    } else {
      matching.forEach((item, index) => columns[index % columnCount].push(item));
    }

    grid.replaceChildren();
    columns.forEach((items, index) => {
      const column = makeElement('div', 'cosmos-col');
      column.dataset.column = String(index);
      items.forEach((item) => {
        const card = makeElement('article', 'cosmos-item');
        card.dataset.caseId = item.id;
        card.dataset.category = item.categoryKey;
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-label', `查看案例：${item.title}`);

        const media = makeElement('div', `cosmos-media ${item.ratio}`);
        const image = makeElement('img');
        image.src = item.cover;
        image.alt = `${item.title} 成稿封面`;
        image.loading = 'eager';
        image.decoding = 'async';

        const hint = makeElement('span', 'cosmos-hint', '查看案例 ↗');

        const quickBtn = makeElement('button', 'cosmos-quick-start-btn', '以此范本开始 →');
        quickBtn.type = 'button';
        quickBtn.dataset.quickTemplateId = item.id;
        quickBtn.setAttribute('aria-label', `直接以「${item.title}」范本开始定制`);
        listen(quickBtn, 'click', (event) => {
          event.stopPropagation();
          onUseCaseTemplate?.(item);
        });

        media.append(image, hint, quickBtn);

        const caption = makeElement('div', 'cosmos-caption');
        const shortVol = item.stats.volume.split(' · ')[0];
        caption.append(
          makeElement('h3', 'cosmos-item-title', item.title),
          makeElement(
            'p',
            'cosmos-item-meta',
            `${item.category} · ${item.stats.agents.replace('专业 Agent ', '专员')} · ${shortVol}`,
          ),
        );
        card.append(media, caption);
        listen(card, 'click', () => openCaseModal(item.id));
        listen(card, 'keydown', (event) => {
          if (event.target !== card) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openCaseModal(item.id);
          }
        });
        column.append(card);
      });
      grid.append(column);
    });
  }

  function updateReturningUserView({
    me = null,
    projects = [],
    rememberedProjectId = null,
    definition = null,
  } = {}) {
    const info = selectReturningUserState({ me, projects, rememberedProjectId, maxRecent: 4 });
    latestResumeProjectId = info.latestProject?.id || null;

    const navEl = doc.querySelector('.sf-nav');
    const navWorkroomBtn = doc.querySelector('#btn-nav-workroom');
    const navNewBtn = doc.querySelector('#btn-nav-new-project');
    const heroPrimaryBtn = doc.querySelector('#btn-hero-start');
    const heroNewBtn = doc.querySelector('#btn-hero-new-project');
    const heroCasesBtn = doc.querySelector('#btn-hero-cases');
    const resumeSection = doc.querySelector('#sf-resume-section');
    const resumeGrid = doc.querySelector('#sf-resume-grid');

    navEl?.classList.toggle('has-returning-user', info.isReturningUser);

    if (navWorkroomBtn) {
      navWorkroomBtn.textContent = info.isReturningUser ? '进入工作台' : '进入工作间';
      navWorkroomBtn.classList.toggle('is-returning-primary', info.isReturningUser);
    }
    if (navNewBtn) {
      navNewBtn.classList.toggle('hidden', !info.isReturningUser);
    }

    if (heroPrimaryBtn) {
      if (info.isReturningUser && info.latestProject) {
        const shortTitle = truncateProjectTitle(info.latestProject.title, 16);
        heroPrimaryBtn.textContent = `继续上次项目：${shortTitle}`;
        heroPrimaryBtn.title = `继续上次项目：${info.latestProject.title}`;
        heroPrimaryBtn.dataset.entryMode = 'resume';
        heroPrimaryBtn.dataset.resumeProjectId = info.latestProject.id;
      } else {
        heroPrimaryBtn.textContent = '发起项目需求';
        heroPrimaryBtn.title = '';
        heroPrimaryBtn.dataset.entryMode = 'new';
        delete heroPrimaryBtn.dataset.resumeProjectId;
      }
    }

    if (heroNewBtn) {
      heroNewBtn.classList.toggle('hidden', !info.isReturningUser);
    }
    if (heroCasesBtn) {
      heroCasesBtn.classList.toggle('hidden', info.isReturningUser);
    }

    if (resumeSection && resumeGrid) {
      if (!info.isReturningUser) {
        resumeSection.classList.add('hidden');
        resumeGrid.replaceChildren();
      } else {
        resumeSection.classList.remove('hidden');
        resumeGrid.replaceChildren();
        info.recentProjects.forEach((proj, idx) => {
          const card = makeElement(
            'button',
            `sf-resume-card${idx === 0 ? ' is-latest' : ''}`,
          );
          card.type = 'button';
          card.setAttribute('role', 'listitem');
          card.dataset.projectId = proj.id;
          card.title = `继续项目：${proj.title}`;

          const top = makeElement('div', 'sf-resume-card-top');
          const badges = makeElement('div', 'sf-resume-card-badges');
          if (idx === 0) {
            badges.append(makeElement('span', 'sf-resume-pill is-recent', '最近工作'));
          }
          const stageLabel =
            deriveStageDisplayLabel(definition, proj) || deriveProjectStatusLabel(proj);
          badges.append(
            makeElement(
              'span',
              `sf-resume-pill${isProjectClosed(proj) ? ' is-done' : ''}`,
              stageLabel,
            ),
          );
          const verTag =
            proj.latestVersion ||
            proj.intakeData?.starterTemplateVersion ||
            null;
          if (verTag) {
            badges.append(makeElement('span', 'sf-resume-ver mono', verTag));
          }
          top.append(badges);

          const titleEl = makeElement('h3', 'sf-resume-card-title', proj.title);

          const foot = makeElement('div', 'sf-resume-card-foot');
          const timeEl = makeElement(
            'span',
            'sf-resume-card-time',
            formatFullTime(proj.updatedAt || proj.createdAt),
          );
          const arrowEl = makeElement('span', 'sf-resume-card-cta', '继续 →');
          foot.append(timeEl, arrowEl);

          card.append(top, titleEl, foot);
          card.addEventListener('click', () => {
            if (typeof onResumeProject === 'function') {
              onResumeProject(proj.id);
            } else {
              onEnterWorkroom?.();
            }
          });
          resumeGrid.append(card);
        });
      }
    }

    return info;
  }

  bindClick('a.sf-brand', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  bindClick('#btn-hero-start', () => {
    if (latestResumeProjectId) {
      if (typeof onResumeProject === 'function') {
        onResumeProject(latestResumeProjectId);
      } else {
        onEnterWorkroom?.();
      }
      return;
    }
    onStartProject?.();
  });
  bindClick('[data-action="start-project"]', () => onStartProject?.());
  bindClick('#btn-nav-workroom, [data-action="enter-workroom"]', () => onEnterWorkroom?.());
  bindClick('#btn-hero-cases, a[href="#cosmos-gallery"]', () => {
    doc.querySelector('#cosmos-gallery')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  const filters = doc.querySelector('#cosmos-filters');
  if (filters) {
    listen(filters, 'click', (event) => {
      const control = event.target.closest('[data-category], [data-filter]');
      if (!control || !filters.contains(control)) return;
      filter = control.dataset.category || control.dataset.filter || 'all';
      filters.querySelectorAll('[data-category], [data-filter]').forEach((button) => {
        const selected = button === control;
        button.classList.toggle('is-active', selected);
        button.setAttribute('aria-pressed', String(selected));
      });
      renderGallery();
    });
  }

  const modal = doc.querySelector('#case-modal');
  listen(doc.querySelector('#btn-close-case-modal'), 'click', closeCaseModal);
  listen(modal, 'click', (event) => {
    if (
      event.target === modal ||
      event.target.classList.contains('case-modal-backdrop') ||
      event.target.matches('[data-modal-backdrop]')
    ) {
      closeCaseModal();
    }
  });
  listen(doc, 'keydown', (event) => {
    if (event.key === 'Escape') closeCaseModal();
  });
  listen(doc.querySelector('#btn-case-use-template'), 'click', () => {
    if (!activeCase) return;
    const selectedCase = activeCase;
    closeCaseModal();
    onUseCaseTemplate?.(selectedCase);
  });

  const mediaQueries = [
    window.matchMedia('(min-width: 680px)'),
    window.matchMedia('(min-width: 1024px)'),
  ];
  mediaQueries.forEach((query) => {
    const handler = () => renderGallery();
    if (query.addEventListener) {
      query.addEventListener('change', handler);
      listeners.push(() => query.removeEventListener('change', handler));
    } else {
      query.addListener(handler);
      listeners.push(() => query.removeListener(handler));
    }
  });

  renderGallery();

  function destroy() {
    hero3d?.destroy();
    listeners.splice(0).forEach((remove) => remove());
  }

  return {
    showStorefront,
    showWorkroom,
    openCaseModal,
    closeCaseModal,
    updateReturningUserView,
    hero3d,
    destroy,
  };
}
