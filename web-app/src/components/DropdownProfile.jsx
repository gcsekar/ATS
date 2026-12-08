import React from 'react';

import UserAvatar from '../images/user-avatar-32.png';

// The account shown in the header: avatar and name only (no menu).
function DropdownProfile() {
  return (
    <div className="inline-flex items-center">
      <img className="w-8 h-8 rounded-full" src={UserAvatar} width="32" height="32" alt="User" />
      <span className="truncate ml-2 text-sm font-medium text-gray-600 dark:text-gray-100">CS Inc.</span>
    </div>
  );
}

export default DropdownProfile;
