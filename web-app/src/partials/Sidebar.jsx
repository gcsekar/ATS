import React, { useState, useEffect, useRef } from "react";
import { NavLink, useLocation } from "react-router-dom";

import SidebarLinkGroup from "./SidebarLinkGroup";
import logo from "../images/applicant_intake_logo.svg";
import aiIcon from "../images/ai_sparkle_icon.svg";

// Left nav menu. Sub-menu links all point to the home page for now; refine later.
const menuItems = [
  {
    label: "Dashboard",
    icon: (
      <>
        <path d="M5.936.278A7.983 7.983 0 0 1 8 0a8 8 0 1 1-8 8c0-.722.104-1.413.278-2.064a1 1 0 1 1 1.932.516A5.99 5.99 0 0 0 2 8a6 6 0 1 0 6-6c-.53 0-1.045.076-1.548.21A1 1 0 1 1 5.936.278Z" />
        <path d="M6.068 7.482A2.003 2.003 0 0 0 8 10a2 2 0 1 0-.518-3.932L3.707 2.293a1 1 0 0 0-1.414 1.414l3.775 3.775Z" />
      </>
    ),
    base: "/",
    items: [{ label: "Main", to: "/" }],
  },
  {
    label: "Sourcing",
    base: "/sourcing",
    icon: <path d="M9 6.855A3.502 3.502 0 0 0 8 0a3.5 3.5 0 0 0-1 6.855v1.656L5.534 9.65a3.5 3.5 0 1 0 1.229 1.578L8 10.267l1.238.962a3.5 3.5 0 1 0 1.229-1.578L9 8.511V6.855ZM6.5 3.5a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0Zm4.803 8.095c.005-.005.01-.01.013-.016l.012-.016a1.5 1.5 0 1 1-.025.032ZM3.5 11c.474 0 .897.22 1.171.563l.013.016.013.017A1.5 1.5 0 1 1 3.5 11Z" />,
    items: [
      { label: "Requisition", to: "/sourcing/requisition" },
      { label: "Sourcing Flow", to: "/sourcing/flow" },
    ],
  },
  {
    label: "Candidate",
    base: "/candidate",
    icon: <path d="M12 1a1 1 0 1 0-2 0v2a3 3 0 0 0 3 3h2a1 1 0 1 0 0-2h-2a1 1 0 0 1-1-1V1ZM1 10a1 1 0 1 0 0 2h2a1 1 0 0 1 1 1v2a1 1 0 1 0 2 0v-2a3 3 0 0 0-3-3H1ZM5 0a1 1 0 0 1 1 1v2a3 3 0 0 1-3 3H1a1 1 0 0 1 0-2h2a1 1 0 0 0 1-1V1a1 1 0 0 1 1-1ZM12 13a1 1 0 0 1 1-1h2a1 1 0 1 0 0-2h-2a3 3 0 0 0-3 3v2a1 1 0 1 0 2 0v-2Z" />,
    items: [{ label: "List by Requisition", to: "/", placeholder: true }],
  },
  {
    label: "Interviewers",
    base: "/interviewers",
    icon: <path d="M8 8a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM8 10c-3.3 0-6 1.8-6 4v1a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-1c0-2.2-2.7-4-6-4Z" />,
    items: [
      { label: "List of Interviewers", to: "/", placeholder: true },
      { label: "Availability", to: "/", placeholder: true },
    ],
  },
];

// Settings section: same structure as Pages. Sub-menu links are placeholders for now.
const settingsItems = [
  {
    label: "Sourcing",
    base: "/settings/sourcing",
    icon: <path d="M9 6.855A3.502 3.502 0 0 0 8 0a3.5 3.5 0 0 0-1 6.855v1.656L5.534 9.65a3.5 3.5 0 1 0 1.229 1.578L8 10.267l1.238.962a3.5 3.5 0 1 0 1.229-1.578L9 8.511V6.855ZM6.5 3.5a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0Zm4.803 8.095c.005-.005.01-.01.013-.016l.012-.016a1.5 1.5 0 1 1-.025.032ZM3.5 11c.474 0 .897.22 1.171.563l.013.016.013.017A1.5 1.5 0 1 1 3.5 11Z" />,
    items: [
      { label: "SLA Targets", to: "/settings/sourcing/sla-targets" },
      { label: "Requisition Status", to: "/", placeholder: true },
      { label: "Sourcing Channels", to: "/settings/sourcing/sourcing-channels" },
    ],
  },
  {
    label: "Agents",
    base: "/settings/agents",
    icon: <path d="M8 0a1 1 0 0 1 1 1v1.06A5 5 0 0 1 13 7v1h1a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h1V7a5 5 0 0 1 4-4.9V1a1 1 0 0 1 1-1ZM6 7a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm4 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z" />,
    items: [
      { label: "LLM Pricing", to: "/settings/agents/llm-pricing" },
      { label: "Configuration", to: "/settings/agents/configuration" },
    ],
  },
  {
    label: "Candidate",
    base: "/settings/candidate",
    icon: <path d="M12 1a1 1 0 1 0-2 0v2a3 3 0 0 0 3 3h2a1 1 0 1 0 0-2h-2a1 1 0 0 1-1-1V1ZM1 10a1 1 0 1 0 0 2h2a1 1 0 0 1 1 1v2a1 1 0 1 0 2 0v-2a3 3 0 0 0-3-3H1ZM5 0a1 1 0 0 1 1 1v2a3 3 0 0 1-3 3H1a1 1 0 0 1 0-2h2a1 1 0 0 0 1-1V1a1 1 0 0 1 1-1ZM12 13a1 1 0 0 1 1-1h2a1 1 0 1 0 0-2h-2a3 3 0 0 0-3 3v2a1 1 0 1 0 2 0v-2Z" />,
    items: [{ label: "Rejection Code & Reasons", to: "/", placeholder: true }],
  },
  {
    label: "Offer",
    base: "/settings/offer",
    icon: <path d="M14 0H2a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V2a2 2 0 0 0-2-2ZM8 12.5a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5ZM9 8.5V9a1 1 0 0 1-2 0V7.5a1 1 0 0 1 1-1 .5.5 0 1 0-.5-.5 1 1 0 0 1-2 0 2.5 2.5 0 1 1 3.5 2.3V8.5Z" />,
    items: [
      { label: "Compensation Band", to: "/", placeholder: true },
      { label: "Decline Reasons", to: "/", placeholder: true },
    ],
  },
  {
    label: "Interviewers",
    base: "/settings/interviewers",
    icon: <path d="M8 8a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM8 10c-3.3 0-6 1.8-6 4v1a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-1c0-2.2-2.7-4-6-4Z" />,
    items: [{ label: "Availability Settings", to: "/", placeholder: true }],
  },
];

// Historical Data section: same structure as Pages. Sub-menu links are placeholders for now.
// Icons are reused from the Settings groups of the same name.
const historicalItems = [
  { label: "Sourcing", base: "/history/sourcing", icon: settingsItems[0].icon, items: [{ label: "Requisition History", to: "/history/sourcing/requisition-history" }] },
  { label: "Candidate", base: "/history/candidate", icon: settingsItems[2].icon, items: [{ label: "Candidate History", to: "/", placeholder: true }] },
  { label: "Interviewers", base: "/history/interviewers", icon: settingsItems[4].icon, items: [{ label: "Interview History", to: "/", placeholder: true }] },
];

const sections = [
  { title: "Pages", groups: menuItems },
  { title: "Settings", groups: settingsItems },
  { title: "Historical Data", groups: historicalItems },
];

function Sidebar({
  sidebarOpen,
  setSidebarOpen,
  variant = 'default',
}) {
  const location = useLocation();
  const { pathname } = location;

  const trigger = useRef(null);
  const sidebar = useRef(null);

  const storedSidebarExpanded = localStorage.getItem("sidebar-expanded");
  const [sidebarExpanded, setSidebarExpanded] = useState(storedSidebarExpanded === null ? true : storedSidebarExpanded === "true");

  // close on click outside
  useEffect(() => {
    const clickHandler = ({ target }) => {
      if (!sidebar.current || !trigger.current) return;
      if (!sidebarOpen || sidebar.current.contains(target) || trigger.current.contains(target)) return;
      setSidebarOpen(false);
    };
    document.addEventListener("click", clickHandler);
    return () => document.removeEventListener("click", clickHandler);
  });

  // close if the esc key is pressed
  useEffect(() => {
    const keyHandler = ({ keyCode }) => {
      if (!sidebarOpen || keyCode !== 27) return;
      setSidebarOpen(false);
    };
    document.addEventListener("keydown", keyHandler);
    return () => document.removeEventListener("keydown", keyHandler);
  });

  useEffect(() => {
    localStorage.setItem("sidebar-expanded", sidebarExpanded);
    if (sidebarExpanded) {
      document.querySelector("body").classList.add("sidebar-expanded");
    } else {
      document.querySelector("body").classList.remove("sidebar-expanded");
    }
  }, [sidebarExpanded]);

  return (
    <div className="min-w-fit">
      {/* Sidebar backdrop (mobile only) */}
      <div
        className={`fixed inset-0 bg-gray-900/30 z-40 lg:hidden lg:z-auto transition-opacity duration-200 ${
          sidebarOpen ? "opacity-100" : "opacity-0 pointer-events-none"
        }`}
        aria-hidden="true"
      ></div>

      {/* Sidebar */}
      <div
        id="sidebar"
        ref={sidebar}
        className={`flex lg:flex! flex-col absolute z-40 left-0 top-0 lg:static lg:left-auto lg:top-auto lg:translate-x-0 h-[100dvh] overflow-y-scroll lg:overflow-y-auto no-scrollbar w-64 lg:w-20 lg:sidebar-expanded:!w-64 shrink-0 bg-white dark:bg-gray-800 p-4 transition-all duration-200 ease-in-out ${sidebarOpen ? "translate-x-0" : "-translate-x-64"} ${variant === 'v2' ? 'border-r border-gray-200 dark:border-gray-700/60' : 'rounded-r-2xl shadow-xs'}`}
      >
        {/* Sidebar header */}
        <div className="flex justify-between mb-10 pr-3 sm:px-2">
          {/* Close button */}
          <button
            ref={trigger}
            className="lg:hidden text-gray-500 hover:text-gray-400"
            onClick={() => setSidebarOpen(!sidebarOpen)}
            aria-controls="sidebar"
            aria-expanded={sidebarOpen}
          >
            <span className="sr-only">Close sidebar</span>
            <svg className="w-6 h-6 fill-current" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M10.7 18.7l1.4-1.4L7.8 13H20v-2H7.8l4.3-4.3-1.4-1.4L4 12z" />
            </svg>
          </button>
          {/* Logo */}
          <NavLink end to="/" className="block">
            <img src={logo} width={32} height={32} alt="Applicant Intake" />
          </NavLink>
        </div>

        {/* Links */}
        <div className="space-y-8">
          {sections.map(({ title, groups }) => (
          <div key={title}>
            <h3 className="text-xs uppercase text-gray-400 dark:text-gray-500 font-semibold pl-3">
              <span className="hidden lg:block lg:sidebar-expanded:hidden text-center w-6" aria-hidden="true">
                •••
              </span>
              <span className="lg:hidden lg:sidebar-expanded:flex items-center gap-1">
                {title}
                {title === "Historical Data" && <img src={aiIcon} width={14} height={14} alt="AI" />}
              </span>
            </h3>
            <ul className="mt-3">
              {groups.map((group) => {
                const groupActive = group.base === "/" ? pathname === "/" : pathname.startsWith(group.base);
                return (
                  <SidebarLinkGroup key={`${title}-${group.label}`} activecondition={groupActive}>
                    {(handleClick, open) => (
                      <React.Fragment>
                        <a
                          href="#0"
                          className={`block text-gray-800 dark:text-gray-100 truncate transition duration-150 ${groupActive ? "" : "hover:text-gray-900 dark:hover:text-white"}`}
                          onClick={(e) => {
                            e.preventDefault();
                            handleClick();
                            setSidebarExpanded(true);
                          }}
                        >
                          <div className="flex items-center justify-between">
                            <div className="flex items-center">
                              <svg className={`shrink-0 fill-current ${groupActive ? "text-violet-500" : "text-gray-400 dark:text-gray-500"}`} xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
                                {group.icon}
                              </svg>
                              <span className="text-sm font-medium ml-4 lg:opacity-0 lg:sidebar-expanded:opacity-100 duration-200">
                                {group.label}
                              </span>
                            </div>
                            <div className="flex shrink-0 ml-2">
                              <svg className={`w-3 h-3 shrink-0 ml-1 fill-current text-gray-400 dark:text-gray-500 ${open && "rotate-180"}`} viewBox="0 0 12 12">
                                <path d="M5.9 11.4L.5 6l1.4-1.4 4 4 4-4L11.3 6z" />
                              </svg>
                            </div>
                          </div>
                        </a>
                        <div className="lg:hidden lg:sidebar-expanded:block">
                          <ul className={`pl-8 mt-1 ${!open && "hidden"}`}>
                            {group.items.map((item) => (
                              <li key={item.label} className="mb-1 last:mb-0">
                                <NavLink
                                  end
                                  to={item.to}
                                  className={({ isActive }) =>
                                    "block transition duration-150 truncate " + (isActive && !item.placeholder ? "text-violet-500" : "text-gray-500/90 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200")
                                  }
                                >
                                  <span className="text-sm font-medium lg:opacity-0 lg:sidebar-expanded:opacity-100 duration-200">
                                    {item.label}
                                  </span>
                                </NavLink>
                              </li>
                            ))}
                          </ul>
                        </div>
                      </React.Fragment>
                    )}
                  </SidebarLinkGroup>
                );
              })}
            </ul>
          </div>
          ))}
        </div>

        {/* Expand / collapse button */}
        <div className="pt-3 hidden lg:inline-flex justify-end mt-auto">
          <div className="w-12 pl-4 pr-3 py-2">
            <button className="text-gray-400 hover:text-gray-500 dark:text-gray-500 dark:hover:text-gray-400" onClick={() => setSidebarExpanded(!sidebarExpanded)}>
              <span className="sr-only">Expand / collapse sidebar</span>
              <svg className="shrink-0 fill-current text-gray-400 dark:text-gray-500 sidebar-expanded:rotate-180" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
                <path d="M15 16a1 1 0 0 1-1-1V1a1 1 0 1 1 2 0v14a1 1 0 0 1-1 1ZM8.586 7H1a1 1 0 1 0 0 2h7.586l-2.793 2.793a1 1 0 1 0 1.414 1.414l4.5-4.5A.997.997 0 0 0 12 8.01M11.924 7.617a.997.997 0 0 0-.217-.324l-4.5-4.5a1 1 0 0 0-1.414 1.414L8.586 7M12 7.99a.996.996 0 0 0-.076-.373Z" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default Sidebar;
